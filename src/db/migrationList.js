'use strict';

const { hasColumn, tableExists } = require('./migrationHelpers');

/**
 * Versioned migration definitions.
 * Each migration has a version, name, and sql string.
 * Migrations 1-14 represent the existing schema that was previously
 * applied via CREATE IF NOT EXISTS / ALTER TABLE try-catch blocks.
 *
 * Migrations with a `detect` function can be detected as already-applied
 * on legacy databases (pre-migration-history). Migrations using only
 * CREATE TABLE/INDEX IF NOT EXISTS are detected automatically.
 */
const migrations = [
  {
    version: 1,
    name: 'create_core_tables',
    sql: `
      CREATE TABLE IF NOT EXISTS users (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        username TEXT NOT NULL UNIQUE,
        password_hash TEXT NOT NULL,
        display_name TEXT,
        email TEXT,
        role TEXT NOT NULL DEFAULT 'admin',
        language TEXT DEFAULT 'en',
        theme TEXT DEFAULT 'default',
        last_login_at TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      );

      CREATE TABLE IF NOT EXISTS sessions (
        sid TEXT PRIMARY KEY,
        data TEXT NOT NULL,
        expires_at INTEGER NOT NULL,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      CREATE INDEX IF NOT EXISTS idx_sessions_expires ON sessions(expires_at);

      CREATE TABLE IF NOT EXISTS peers (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        description TEXT,
        public_key TEXT NOT NULL UNIQUE,
        private_key_encrypted TEXT,
        preshared_key_encrypted TEXT,
        allowed_ips TEXT NOT NULL,
        endpoint TEXT,
        dns TEXT,
        persistent_keepalive INTEGER DEFAULT 25,
        enabled INTEGER NOT NULL DEFAULT 1,
        transfer_rx INTEGER DEFAULT 0,
        transfer_tx INTEGER DEFAULT 0,
        latest_handshake INTEGER,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      );

      CREATE TABLE IF NOT EXISTS routes (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        domain TEXT NOT NULL UNIQUE,
        target_ip TEXT NOT NULL,
        target_port INTEGER NOT NULL,
        description TEXT,
        peer_id INTEGER,
        https_enabled INTEGER NOT NULL DEFAULT 1,
        basic_auth_enabled INTEGER NOT NULL DEFAULT 0,
        basic_auth_user TEXT,
        basic_auth_password_hash TEXT,
        enabled INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now')),
        FOREIGN KEY (peer_id) REFERENCES peers(id) ON DELETE SET NULL
      );

      CREATE TABLE IF NOT EXISTS activity_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        event_type TEXT NOT NULL,
        message TEXT NOT NULL,
        details TEXT,
        source TEXT,
        ip_address TEXT,
        severity TEXT DEFAULT 'info',
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      CREATE INDEX IF NOT EXISTS idx_activity_created ON activity_log(created_at);
      CREATE INDEX IF NOT EXISTS idx_activity_type ON activity_log(event_type);

      CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      );

      CREATE TABLE IF NOT EXISTS traffic_snapshots (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        upload_bytes INTEGER NOT NULL,
        download_bytes INTEGER NOT NULL,
        peer_count INTEGER NOT NULL,
        recorded_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      CREATE INDEX IF NOT EXISTS idx_traffic_recorded ON traffic_snapshots(recorded_at);
    `,
  },
  {
    version: 2,
    name: 'add_backend_https_column',
    sql: `ALTER TABLE routes ADD COLUMN backend_https INTEGER NOT NULL DEFAULT 0;`,
    detect: (db) => hasColumn(db, 'routes', 'backend_https'),
  },
  {
    version: 3,
    name: 'create_webhooks_table',
    sql: `
      CREATE TABLE IF NOT EXISTS webhooks (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        url TEXT NOT NULL,
        events TEXT NOT NULL DEFAULT '*',
        description TEXT,
        enabled INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
    `,
  },
  {
    version: 4,
    name: 'add_peers_tags_column',
    sql: `ALTER TABLE peers ADD COLUMN tags TEXT DEFAULT '';`,
    detect: (db) => hasColumn(db, 'peers', 'tags'),
  },
  {
    version: 5,
    name: 'add_l4_routing_columns',
    sql: `
      ALTER TABLE routes ADD COLUMN route_type TEXT NOT NULL DEFAULT 'http';
      ALTER TABLE routes ADD COLUMN l4_protocol TEXT;
      ALTER TABLE routes ADD COLUMN l4_listen_port TEXT;
      ALTER TABLE routes ADD COLUMN l4_tls_mode TEXT;
    `,
    detect: (db) => hasColumn(db, 'routes', 'route_type'),
  },
  {
    version: 6,
    name: 'relax_domain_constraint_for_l4',
    sql: `
      CREATE TABLE IF NOT EXISTS routes_new (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        domain TEXT,
        target_ip TEXT NOT NULL,
        target_port INTEGER NOT NULL,
        description TEXT,
        peer_id INTEGER,
        https_enabled INTEGER NOT NULL DEFAULT 1,
        basic_auth_enabled INTEGER NOT NULL DEFAULT 0,
        basic_auth_user TEXT,
        basic_auth_password_hash TEXT,
        enabled INTEGER NOT NULL DEFAULT 1,
        backend_https INTEGER NOT NULL DEFAULT 0,
        route_type TEXT NOT NULL DEFAULT 'http',
        l4_protocol TEXT,
        l4_listen_port TEXT,
        l4_tls_mode TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now')),
        FOREIGN KEY (peer_id) REFERENCES peers(id) ON DELETE SET NULL
      );
      INSERT INTO routes_new (
        id, domain, target_ip, target_port, description, peer_id,
        https_enabled, basic_auth_enabled, basic_auth_user, basic_auth_password_hash,
        enabled, backend_https, route_type, l4_protocol, l4_listen_port, l4_tls_mode,
        created_at, updated_at
      ) SELECT
        id, domain, target_ip, target_port, description, peer_id,
        https_enabled, basic_auth_enabled, basic_auth_user, basic_auth_password_hash,
        enabled, backend_https, route_type, l4_protocol, l4_listen_port, l4_tls_mode,
        created_at, updated_at
      FROM routes;
      DROP TABLE routes;
      ALTER TABLE routes_new RENAME TO routes;
    `,
    detect: (db) => {
      const row = db.prepare(
        `SELECT sql FROM sqlite_master WHERE type='table' AND name='routes'`
      ).get();
      // Already applied if domain is NOT "NOT NULL UNIQUE"
      return row && !row.sql.includes('domain TEXT NOT NULL UNIQUE');
    },
  },
  {
    version: 7,
    name: 'add_performance_indexes',
    sql: `
      CREATE INDEX IF NOT EXISTS idx_peers_name ON peers(name);
      CREATE INDEX IF NOT EXISTS idx_routes_domain ON routes(domain);
      CREATE INDEX IF NOT EXISTS idx_routes_peer_id ON routes(peer_id);
      CREATE INDEX IF NOT EXISTS idx_peers_enabled ON peers(enabled);
      CREATE INDEX IF NOT EXISTS idx_routes_enabled ON routes(enabled);
      CREATE INDEX IF NOT EXISTS idx_routes_route_type ON routes(route_type);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_routes_domain_unique ON routes(domain) WHERE domain IS NOT NULL AND domain != '';
      CREATE INDEX IF NOT EXISTS idx_activity_created_desc ON activity_log(created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_activity_type_created ON activity_log(event_type, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_peers_enabled_created ON peers(enabled, created_at);
      CREATE INDEX IF NOT EXISTS idx_routes_enabled_domain ON routes(enabled, domain);
    `,
  },
  {
    version: 8,
    name: 'create_route_auth_tables',
    sql: `
      CREATE TABLE IF NOT EXISTS route_auth (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        route_id INTEGER NOT NULL UNIQUE,
        auth_type TEXT NOT NULL,
        two_factor_enabled INTEGER NOT NULL DEFAULT 0,
        two_factor_method TEXT,
        email TEXT,
        password_hash TEXT,
        totp_secret_encrypted TEXT,
        session_max_age INTEGER NOT NULL DEFAULT 86400000,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now')),
        FOREIGN KEY (route_id) REFERENCES routes(id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_route_auth_route_id ON route_auth(route_id);

      CREATE TABLE IF NOT EXISTS route_auth_sessions (
        id TEXT PRIMARY KEY,
        route_id INTEGER NOT NULL,
        email TEXT NOT NULL,
        ip_address TEXT,
        two_factor_pending INTEGER NOT NULL DEFAULT 0,
        expires_at TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        FOREIGN KEY (route_id) REFERENCES routes(id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_route_auth_sessions_expires ON route_auth_sessions(expires_at);
      CREATE INDEX IF NOT EXISTS idx_route_auth_sessions_route_pending ON route_auth_sessions(route_id, two_factor_pending);

      CREATE TABLE IF NOT EXISTS route_auth_otp (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        route_id INTEGER NOT NULL,
        code_hash TEXT NOT NULL,
        email TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        used INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        FOREIGN KEY (route_id) REFERENCES routes(id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_route_auth_otp_route_email ON route_auth_otp(route_id, email);
    `,
  },
  {
    version: 9,
    name: 'add_branding_columns',
    sql: `
      ALTER TABLE routes ADD COLUMN branding_title TEXT;
      ALTER TABLE routes ADD COLUMN branding_text TEXT;
      ALTER TABLE routes ADD COLUMN branding_logo TEXT;
      ALTER TABLE routes ADD COLUMN branding_color TEXT;
      ALTER TABLE routes ADD COLUMN branding_bg TEXT;
      ALTER TABLE routes ADD COLUMN branding_bg_image TEXT;
    `,
    detect: (db) => hasColumn(db, 'routes', 'branding_title'),
  },
  {
    version: 10,
    name: 'add_ip_filter_columns',
    sql: `
      ALTER TABLE routes ADD COLUMN ip_filter_enabled INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE routes ADD COLUMN ip_filter_mode TEXT;
      ALTER TABLE routes ADD COLUMN ip_filter_rules TEXT;
    `,
    detect: (db) => hasColumn(db, 'routes', 'ip_filter_enabled'),
  },
  {
    version: 11,
    name: 'add_monitoring_columns',
    sql: `
      ALTER TABLE routes ADD COLUMN monitoring_enabled INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE routes ADD COLUMN monitoring_status TEXT;
      ALTER TABLE routes ADD COLUMN monitoring_last_check TEXT;
      ALTER TABLE routes ADD COLUMN monitoring_last_change TEXT;
      ALTER TABLE routes ADD COLUMN monitoring_response_time INTEGER;
    `,
    detect: (db) => hasColumn(db, 'routes', 'monitoring_enabled'),
  },
  {
    version: 12,
    name: 'create_peer_traffic_snapshots',
    sql: `
      CREATE TABLE IF NOT EXISTS peer_traffic_snapshots (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        peer_id INTEGER NOT NULL,
        upload_bytes INTEGER NOT NULL DEFAULT 0,
        download_bytes INTEGER NOT NULL DEFAULT 0,
        recorded_at TEXT NOT NULL DEFAULT (datetime('now')),
        FOREIGN KEY (peer_id) REFERENCES peers(id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_peer_traffic_peer_recorded ON peer_traffic_snapshots(peer_id, recorded_at);
      CREATE INDEX IF NOT EXISTS idx_peer_traffic_recorded ON peer_traffic_snapshots(recorded_at);
    `,
  },
  {
    version: 13,
    name: 'add_peers_total_rx_tx',
    sql: `
      ALTER TABLE peers ADD COLUMN total_rx INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE peers ADD COLUMN total_tx INTEGER NOT NULL DEFAULT 0;
    `,
    detect: (db) => hasColumn(db, 'peers', 'total_rx'),
  },
  {
    version: 14,
    name: 'create_login_attempts_table',
    sql: `
      CREATE TABLE IF NOT EXISTS login_attempts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        identifier TEXT NOT NULL,
        type TEXT NOT NULL,
        ip_address TEXT,
        failed_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      CREATE INDEX IF NOT EXISTS idx_login_attempts_identifier ON login_attempts(identifier, failed_at);
      CREATE INDEX IF NOT EXISTS idx_login_attempts_failed_at ON login_attempts(failed_at);
    `,
  },
  {
    version: 15,
    name: 'create_api_tokens_table',
    sql: `
      CREATE TABLE IF NOT EXISTS api_tokens (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        token_hash TEXT NOT NULL UNIQUE,
        scopes TEXT NOT NULL DEFAULT '[]',
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        expires_at TEXT,
        last_used_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_api_tokens_hash ON api_tokens(token_hash);
    `,
  },
  {
    version: 16,
    name: 'add_peers_expires_at',
    sql: `ALTER TABLE peers ADD COLUMN expires_at TEXT;`,
    detect: (db) => hasColumn(db, 'peers', 'expires_at'),
  },
  {
    version: 17,
    name: 'add_route_peer_acl',
    sql: `
      ALTER TABLE routes ADD COLUMN acl_enabled INTEGER DEFAULT 0;
      CREATE TABLE IF NOT EXISTS route_peer_acl (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        route_id INTEGER NOT NULL REFERENCES routes(id) ON DELETE CASCADE,
        peer_id INTEGER NOT NULL REFERENCES peers(id) ON DELETE CASCADE,
        UNIQUE(route_id, peer_id)
      );
      CREATE INDEX IF NOT EXISTS idx_route_peer_acl_route ON route_peer_acl(route_id);
    `,
    detect: (db) => hasColumn(db, 'routes', 'acl_enabled'),
  },
  {
    version: 18,
    name: 'add_compress_enabled',
    sql: `ALTER TABLE routes ADD COLUMN compress_enabled INTEGER DEFAULT 0;`,
    detect: (db) => hasColumn(db, 'routes', 'compress_enabled'),
  },
  {
    version: 19,
    name: 'add_custom_headers',
    sql: `ALTER TABLE routes ADD COLUMN custom_headers TEXT;`,
    detect: (db) => hasColumn(db, 'routes', 'custom_headers'),
  },
  {
    version: 20,
    name: 'add_rate_limit_columns',
    sql: `
      ALTER TABLE routes ADD COLUMN rate_limit_enabled INTEGER DEFAULT 0;
      ALTER TABLE routes ADD COLUMN rate_limit_requests INTEGER DEFAULT 100;
      ALTER TABLE routes ADD COLUMN rate_limit_window TEXT DEFAULT '1m';
    `,
    detect: (db) => hasColumn(db, 'routes', 'rate_limit_enabled'),
  },
  {
    version: 21,
    name: 'add_retry_columns',
    sql: `
      ALTER TABLE routes ADD COLUMN retry_enabled INTEGER DEFAULT 0;
      ALTER TABLE routes ADD COLUMN retry_count INTEGER DEFAULT 3;
      ALTER TABLE routes ADD COLUMN retry_match_status TEXT DEFAULT '502,503,504';
    `,
    detect: (db) => hasColumn(db, 'routes', 'retry_enabled'),
  },
  {
    version: 22,
    name: 'add_backends_column',
    sql: `ALTER TABLE routes ADD COLUMN backends TEXT;`,
    detect: (db) => hasColumn(db, 'routes', 'backends'),
  },
  {
    version: 23,
    name: 'add_sticky_session_columns',
    sql: `
      ALTER TABLE routes ADD COLUMN sticky_enabled INTEGER DEFAULT 0;
      ALTER TABLE routes ADD COLUMN sticky_cookie_name TEXT DEFAULT 'gc_sticky';
      ALTER TABLE routes ADD COLUMN sticky_cookie_ttl TEXT DEFAULT '3600';
    `,
    detect: (db) => hasColumn(db, 'routes', 'sticky_enabled'),
  },
  {
    version: 24,
    name: 'add_circuit_breaker_columns',
    sql: `
      ALTER TABLE routes ADD COLUMN circuit_breaker_enabled INTEGER DEFAULT 0;
      ALTER TABLE routes ADD COLUMN circuit_breaker_threshold INTEGER DEFAULT 5;
      ALTER TABLE routes ADD COLUMN circuit_breaker_timeout INTEGER DEFAULT 30;
      ALTER TABLE routes ADD COLUMN circuit_breaker_status TEXT DEFAULT 'closed';
    `,
    detect: (db) => hasColumn(db, 'routes', 'circuit_breaker_enabled'),
  },
  {
    version: 25,
    name: 'create_peer_groups',
    sql: `
      CREATE TABLE IF NOT EXISTS peer_groups (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL UNIQUE,
        color TEXT DEFAULT '#6b7280',
        description TEXT,
        created_at TEXT DEFAULT (datetime('now'))
      );
      ALTER TABLE peers ADD COLUMN group_id INTEGER REFERENCES peer_groups(id) ON DELETE SET NULL;
      CREATE INDEX IF NOT EXISTS idx_peers_group_id ON peers(group_id);
    `,
    detect: (db) => hasColumn(db, 'peers', 'group_id'),
  },
  {
    version: 26,
    name: 'add_mirror_columns',
    sql: `
      ALTER TABLE routes ADD COLUMN mirror_enabled INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE routes ADD COLUMN mirror_targets TEXT;
    `,
    detect: (db) => hasColumn(db, 'routes', 'mirror_enabled'),
  },
  {
    version: 27,
    name: 'add_debug_enabled',
    sql: 'ALTER TABLE routes ADD COLUMN debug_enabled INTEGER DEFAULT 0;',
    detect: (db) => hasColumn(db, 'routes', 'debug_enabled'),
  },
  {
    version: 28,
    name: 'add_bot_blocker',
    sql: `
      ALTER TABLE routes ADD COLUMN bot_blocker_enabled INTEGER DEFAULT 0;
      ALTER TABLE routes ADD COLUMN bot_blocker_mode TEXT DEFAULT 'block';
      ALTER TABLE routes ADD COLUMN bot_blocker_count INTEGER DEFAULT 0;
      ALTER TABLE routes ADD COLUMN bot_blocker_config TEXT;
    `,
    detect: (db) => hasColumn(db, 'routes', 'bot_blocker_enabled'),
  },
  {
    version: 29,
    name: 'add_token_peer_binding',
    sql: 'ALTER TABLE api_tokens ADD COLUMN peer_id INTEGER REFERENCES peers(id) ON DELETE SET NULL;',
    detect: (db) => hasColumn(db, 'api_tokens', 'peer_id'),
  },
  {
    version: 30,
    name: 'add_machine_binding',
    sql: `
      ALTER TABLE api_tokens ADD COLUMN machine_fingerprint TEXT;
      ALTER TABLE api_tokens ADD COLUMN machine_binding_enabled INTEGER DEFAULT 0;
    `,
    detect: (db) => hasColumn(db, 'api_tokens', 'machine_fingerprint'),
  },
  {
    version: 31,
    name: 'create_rdp_routes',
    sql: `
      CREATE TABLE IF NOT EXISTS rdp_routes (
        id INTEGER PRIMARY KEY AUTOINCREMENT,

        -- Connection
        name TEXT NOT NULL,
        description TEXT,
        host TEXT NOT NULL,
        port INTEGER NOT NULL DEFAULT 3389,
        external_hostname TEXT,
        external_port INTEGER,
        access_mode TEXT NOT NULL DEFAULT 'internal',
        gateway_host TEXT,
        gateway_port INTEGER DEFAULT 443,
        enabled INTEGER NOT NULL DEFAULT 1,

        -- Authentication (encrypted via AES-256-GCM)
        credential_mode TEXT NOT NULL DEFAULT 'none',
        username_encrypted TEXT,
        password_encrypted TEXT,
        domain TEXT,

        -- Display
        resolution_mode TEXT DEFAULT 'fullscreen',
        resolution_width INTEGER,
        resolution_height INTEGER,
        multi_monitor INTEGER DEFAULT 0,
        color_depth INTEGER DEFAULT 32,

        -- Resource Redirect
        redirect_clipboard INTEGER DEFAULT 1,
        redirect_printers INTEGER DEFAULT 0,
        redirect_drives INTEGER DEFAULT 0,
        redirect_usb INTEGER DEFAULT 0,
        redirect_smartcard INTEGER DEFAULT 0,
        audio_mode TEXT DEFAULT 'local',

        -- Performance
        network_profile TEXT DEFAULT 'auto',
        nla_enabled INTEGER DEFAULT 1,
        disable_wallpaper INTEGER DEFAULT 0,
        disable_themes INTEGER DEFAULT 0,
        disable_animations INTEGER DEFAULT 0,
        bandwidth_limit INTEGER,

        -- Session
        session_timeout INTEGER,
        admin_session INTEGER DEFAULT 0,
        remote_app TEXT,
        start_program TEXT,

        -- Wake-on-LAN
        wol_enabled INTEGER DEFAULT 0,
        wol_mac_address TEXT,

        -- Maintenance Window
        maintenance_enabled INTEGER DEFAULT 0,
        maintenance_schedule TEXT,

        -- Session Sharing (Phase 2, prepared)
        sharing_enabled INTEGER DEFAULT 0,
        sharing_mode TEXT DEFAULT 'view',
        sharing_require_consent INTEGER DEFAULT 1,

        -- Screenshot Preview
        screenshot_enabled INTEGER DEFAULT 0,
        screenshot_data TEXT,

        -- Credential Rotation
        credential_rotation_enabled INTEGER DEFAULT 0,
        credential_rotation_days INTEGER DEFAULT 90,
        credential_rotation_last TEXT,

        -- Access Control
        token_ids TEXT,

        -- Notes & Tags
        notes TEXT,
        tags TEXT,

        -- Monitoring
        health_check_enabled INTEGER DEFAULT 1,

        -- Meta
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      );

      CREATE INDEX IF NOT EXISTS idx_rdp_routes_enabled ON rdp_routes(enabled);
      CREATE INDEX IF NOT EXISTS idx_rdp_routes_access_mode ON rdp_routes(access_mode);

      CREATE TABLE IF NOT EXISTS rdp_sessions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        rdp_route_id INTEGER NOT NULL,
        token_id INTEGER,
        token_name TEXT,
        peer_id INTEGER,
        status TEXT NOT NULL DEFAULT 'active',
        started_at TEXT NOT NULL DEFAULT (datetime('now')),
        last_heartbeat TEXT,
        ended_at TEXT,
        duration_seconds INTEGER,
        end_reason TEXT,
        client_ip TEXT,
        FOREIGN KEY (rdp_route_id) REFERENCES rdp_routes(id) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS idx_rdp_sessions_route ON rdp_sessions(rdp_route_id);
      CREATE INDEX IF NOT EXISTS idx_rdp_sessions_status ON rdp_sessions(status);
      CREATE INDEX IF NOT EXISTS idx_rdp_sessions_started ON rdp_sessions(started_at DESC);
    `,
  },
  {
    version: 32,
    name: 'unified_user_model',
    sql: `
      ALTER TABLE users ADD COLUMN enabled INTEGER NOT NULL DEFAULT 1;
      ALTER TABLE api_tokens ADD COLUMN user_id INTEGER REFERENCES users(id) ON DELETE CASCADE;
      CREATE INDEX IF NOT EXISTS idx_api_tokens_user_id ON api_tokens(user_id);
    `,
    detect: (db) => hasColumn(db, 'api_tokens', 'user_id'),
  },
  {
    version: 33,
    name: 'user_visibility_on_routes',
    sql: `
      ALTER TABLE routes ADD COLUMN user_ids TEXT;
      ALTER TABLE rdp_routes ADD COLUMN user_ids TEXT;
    `,
    detect: (db) => hasColumn(db, 'routes', 'user_ids'),
  },
  {
    version: 34,
    name: 'add_split_tunnel_override',
    sql: `ALTER TABLE api_tokens ADD COLUMN split_tunnel_override TEXT DEFAULT NULL;`,
    detect: (db) => hasColumn(db, 'api_tokens', 'split_tunnel_override'),
  },
  {
    version: 35,
    name: 'peer_internal_hostname',
    // Per-peer DNS hostname for internal resolution (feature: internal_dns).
    // hostname is lowercase, DNS-label-clean, max 63 chars (RFC 1123).
    // hostname_source = 'admin' | 'agent' | 'stale' (post-restore marker).
    // UNIQUE via index with NOCASE collation so 'Foo' and 'foo' dedup.
    sql: `
      ALTER TABLE peers ADD COLUMN hostname TEXT;
      ALTER TABLE peers ADD COLUMN hostname_source TEXT;
      ALTER TABLE peers ADD COLUMN hostname_reported_at TEXT;
      CREATE UNIQUE INDEX IF NOT EXISTS idx_peers_hostname_nocase
        ON peers(hostname COLLATE NOCASE)
        WHERE hostname IS NOT NULL;
    `,
    detect: (db) => hasColumn(db, 'peers', 'hostname'),
  },
  {
    version: 36,
    name: 'add_gateway_support',
    // SQLite ALTER TABLE ADD COLUMN silently ignores REFERENCES in some versions;
    // we add the column WITHOUT inline FK and rely on service-layer validation.
    // FK cascades for gateway_meta.peer_id work because gateway_meta is CREATE TABLE (not ALTER).
    detect: (db) => hasColumn(db, 'peers', 'peer_type'),
    sql: `
      ALTER TABLE peers ADD COLUMN peer_type TEXT NOT NULL DEFAULT 'regular';

      ALTER TABLE routes ADD COLUMN target_kind TEXT NOT NULL DEFAULT 'peer';
      ALTER TABLE routes ADD COLUMN target_peer_id INTEGER;
      ALTER TABLE routes ADD COLUMN target_lan_host TEXT;
      ALTER TABLE routes ADD COLUMN target_lan_port INTEGER;
      ALTER TABLE routes ADD COLUMN wol_enabled INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE routes ADD COLUMN wol_mac TEXT;

      CREATE TABLE IF NOT EXISTS gateway_meta (
        peer_id INTEGER PRIMARY KEY REFERENCES peers(id) ON DELETE CASCADE,
        api_port INTEGER NOT NULL DEFAULT 9876,
        api_token_hash TEXT NOT NULL,
        push_token_encrypted TEXT NOT NULL,
        needs_repair INTEGER NOT NULL DEFAULT 0,
        last_seen_at INTEGER,
        last_config_hash TEXT,
        created_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_routes_target_peer_id ON routes(target_peer_id);
      CREATE INDEX IF NOT EXISTS idx_gateway_meta_api_token_hash ON gateway_meta(api_token_hash);
    `,
  },
  {
    version: 37,
    name: 'gateway_meta_last_health',
    sql: `ALTER TABLE gateway_meta ADD COLUMN last_health TEXT;`,
    detect: (db) => hasColumn(db, 'gateway_meta', 'last_health'),
  },
  {
    // Option B: RDP routes can be fronted by a Home Gateway. When the
    // user picks access_mode='gateway', the service layer auto-creates
    // a linked L4 route (listen_port + target_lan_host + target_lan_port
    // mapped from the RDP config) and tracks its id here so delete/
    // update can keep both rows in lockstep.
    version: 38,
    name: 'rdp_routes_gateway_link',
    sql: `
      ALTER TABLE rdp_routes ADD COLUMN gateway_peer_id INTEGER
        REFERENCES peers(id) ON DELETE SET NULL;
      ALTER TABLE rdp_routes ADD COLUMN gateway_listen_port INTEGER;
      ALTER TABLE rdp_routes ADD COLUMN gateway_l4_route_id INTEGER
        REFERENCES routes(id) ON DELETE SET NULL;
      CREATE INDEX IF NOT EXISTS idx_rdp_routes_gateway_peer ON rdp_routes(gateway_peer_id);
    `,
    detect: (db) => hasColumn(db, 'rdp_routes', 'gateway_peer_id'),
  },
  {
    // Tag registry — peer.tags remains a CSV on the peer row (unchanged),
    // this table is the canonical list for the Tags admin card. Entries
    // may exist without any peer having the tag yet (pre-registered).
    // Initially seeded from existing distinct values in peers.tags by the
    // tags service on first list() so migration stays schema-only.
    version: 39,
    name: 'create_tags_registry',
    sql: `
      CREATE TABLE IF NOT EXISTS tags (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL UNIQUE COLLATE NOCASE,
        created_at TEXT DEFAULT (datetime('now'))
      );
      CREATE INDEX IF NOT EXISTS idx_tags_name ON tags(name);
    `,
    detect: (db) => {
      const row = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='tags'").get();
      return !!row;
    },
  },
  {
    // Pairing-code mechanism for the install-pve.sh / one-shot bootstrap
    // flow: dashboard generates a short cleartext token (XXXX-XXXX-XXXX-
    // XXXX@host) shown once, installer POSTs it to /api/v1/gateway/pair
    // and gets the gateway.env content back. Codes are SHA-256 hashed
    // at rest, single-active per peer (regenerate invalidates prior),
    // 10-min TTL, one-shot (consumed_at set atomically on redeem).
    version: 40,
    name: 'create_gateway_pairing_codes',
    sql: `
      CREATE TABLE IF NOT EXISTS gateway_pairing_codes (
        code_hash TEXT PRIMARY KEY,
        peer_id INTEGER NOT NULL REFERENCES peers(id) ON DELETE CASCADE,
        expires_at INTEGER NOT NULL,
        consumed_at INTEGER,
        consumed_from_ip TEXT,
        created_at INTEGER NOT NULL DEFAULT (CAST(strftime('%s','now') AS INTEGER) * 1000)
      );
      CREATE INDEX IF NOT EXISTS idx_gateway_pairing_codes_peer ON gateway_pairing_codes(peer_id);
      CREATE INDEX IF NOT EXISTS idx_gateway_pairing_codes_expires ON gateway_pairing_codes(expires_at);
    `,
    detect: (db) => {
      const row = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='gateway_pairing_codes'").get();
      return !!row;
    },
  },
  {
    // Gateway-Pool: groups gateway-peers for failover or load-balancing.
    // Routes can target a single peer (target_peer_id, pin-mode,
    // unchanged) OR a pool (target_pool_id, dynamic resolution at render
    // time). Pool routes keep target_kind='gateway' so existing
    // companion-sync paths recognize them; target_pool_id is ADDITIVE.
    //
    // gateway_meta gets the alive-state + outage timestamps directly.
    // settings gets the gateway_down_threshold_s default (90 s).
    version: 41,
    name: 'create_gateway_pools',
    sql: `
      CREATE TABLE IF NOT EXISTS gateway_pools (
        id                    INTEGER PRIMARY KEY AUTOINCREMENT,
        name                  TEXT NOT NULL UNIQUE,
        mode                  TEXT NOT NULL DEFAULT 'failover',
        lb_policy             TEXT,
        failback_cooldown_s   INTEGER NOT NULL,
        outage_message        TEXT,
        enabled               INTEGER NOT NULL DEFAULT 1,
        created_at            DATETIME NOT NULL DEFAULT (datetime('now')),
        updated_at            DATETIME NOT NULL DEFAULT (datetime('now'))
      );
      CREATE INDEX IF NOT EXISTS idx_gateway_pools_enabled ON gateway_pools(enabled);

      CREATE TABLE IF NOT EXISTS gateway_pool_members (
        pool_id    INTEGER NOT NULL REFERENCES gateway_pools(id) ON DELETE CASCADE,
        peer_id    INTEGER NOT NULL REFERENCES peers(id) ON DELETE CASCADE,
        priority   INTEGER NOT NULL DEFAULT 100,
        PRIMARY KEY (pool_id, peer_id)
      );
      CREATE INDEX IF NOT EXISTS idx_pool_members_peer ON gateway_pool_members(peer_id);

      ALTER TABLE routes      ADD COLUMN target_pool_id INTEGER REFERENCES gateway_pools(id);
      ALTER TABLE rdp_routes  ADD COLUMN gateway_pool_id INTEGER REFERENCES gateway_pools(id);

      ALTER TABLE gateway_meta ADD COLUMN alive INTEGER NOT NULL DEFAULT 1;
      ALTER TABLE gateway_meta ADD COLUMN went_down_at INTEGER;
      ALTER TABLE gateway_meta ADD COLUMN recovered_first_hb_at INTEGER;

      INSERT OR IGNORE INTO settings (key, value)
        VALUES ('gateway_down_threshold_s', '90');
    `,
    detect: (db) => {
      const row = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='gateway_pools'").get();
      return !!row;
    },
  },
  {
    // Per-gateway proxy_port. Some hosts (e.g. Synology DSM) already bind
    // 8080 on 0.0.0.0, blocking the companion's tunnel-IP listen. Allow
    // each gateway to declare its own proxy port; server-side caddy renders
    // backend dial strings with the per-peer port instead of hardcoded 8080.
    version: 42,
    name: 'gateway_meta_proxy_port',
    sql: `
      ALTER TABLE gateway_meta ADD COLUMN proxy_port INTEGER NOT NULL DEFAULT 8080;
    `,
    detect: (db) => hasColumn(db, 'gateway_meta', 'proxy_port'),
  },
  {
    // Pool failover via DB pivot. When a pool member goes offline, the
    // routes pinned to it are reassigned to the next-priority alive
    // sibling; original_peer_id records where the route originally lived
    // so it can be moved back when the original peer recovers. NULL means
    // the route is in its normal state.
    version: 43,
    name: 'routes_original_peer_id',
    sql: `
      ALTER TABLE routes ADD COLUMN original_peer_id INTEGER REFERENCES peers(id) ON DELETE SET NULL;
    `,
    detect: (db) => hasColumn(db, 'routes', 'original_peer_id'),
  },
  {
    version: 44,
    name: 'gateway_meta_update_tracking',
    sql: `
      ALTER TABLE gateway_meta ADD COLUMN update_request_id TEXT;
      ALTER TABLE gateway_meta ADD COLUMN update_requested_at INTEGER;
      ALTER TABLE gateway_meta ADD COLUMN update_target_version TEXT;
    `,
    detect: (db) => hasColumn(db, 'gateway_meta', 'update_request_id'),
  },
  {
    version: 45,
    name: 'create_route_auth_share_links',
    sql: `
      CREATE TABLE IF NOT EXISTS route_auth_share_links (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        route_id INTEGER NOT NULL,
        token_hash TEXT NOT NULL UNIQUE,
        label TEXT,
        created_by_user_id INTEGER,
        one_time INTEGER NOT NULL DEFAULT 0,
        expires_at TEXT NOT NULL,
        redeemed_count INTEGER NOT NULL DEFAULT 0,
        last_redeemed_at TEXT,
        last_redeemed_ip TEXT,
        revoked_at TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        FOREIGN KEY (route_id) REFERENCES routes(id) ON DELETE CASCADE,
        FOREIGN KEY (created_by_user_id) REFERENCES users(id) ON DELETE SET NULL
      );
      CREATE INDEX IF NOT EXISTS idx_share_links_token ON route_auth_share_links(token_hash);
      CREATE INDEX IF NOT EXISTS idx_share_links_route ON route_auth_share_links(route_id);
      ALTER TABLE route_auth_sessions ADD COLUMN share_link_id INTEGER REFERENCES route_auth_share_links(id) ON DELETE SET NULL;
    `,
    detect: (db) => hasColumn(db, 'route_auth_sessions', 'share_link_id'),
  },
  {
    version: 46,
    name: 'create_access_rules',
    sql: `
      CREATE TABLE IF NOT EXISTS access_rules (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        target_type TEXT NOT NULL,
        target_id INTEGER NOT NULL,
        mode TEXT NOT NULL,
        schedule TEXT NOT NULL,
        valid_from TEXT,
        valid_until TEXT,
        label TEXT,
        enabled INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      CREATE INDEX IF NOT EXISTS idx_access_rules_target ON access_rules(target_type, target_id);
    `,
    detect: (db) => hasColumn(db, 'access_rules', 'mode'),
  },
  {
    version: 47,
    name: 'gateway_meta_discovery',
    sql: `
      ALTER TABLE gateway_meta ADD COLUMN discovery_enabled INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE gateway_meta ADD COLUMN discovery_active_scan INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE gateway_meta ADD COLUMN discovery_subnets TEXT;
      ALTER TABLE gateway_meta ADD COLUMN discovery_category_mode TEXT NOT NULL DEFAULT 'include';
      ALTER TABLE gateway_meta ADD COLUMN discovery_categories TEXT;
    `,
    detect: (db) => hasColumn(db, 'gateway_meta', 'discovery_enabled'),
  },
  {
    // Per-gateway LAN IP, self-reported via heartbeat. Used to rewrite a
    // loopback X-Gateway-Target (127.0.0.1, host-relative) to the home
    // gateway's real LAN address when a co-located service's route has
    // failed over to a sibling. NULL = not yet reported / old companion.
    version: 48,
    name: 'gateway_meta_lan_ip',
    sql: `
      ALTER TABLE gateway_meta ADD COLUMN lan_ip TEXT;
    `,
    detect: (db) => hasColumn(db, 'gateway_meta', 'lan_ip'),
  },
  {
    // Persist consumed TOTP codes so route-auth replay protection survives a
    // process restart. The previous in-memory map was wiped on restart,
    // leaving a <=90s window in which an intercepted code could be replayed.
    // Rows past the 90s validation window are pruned opportunistically on
    // each write; the UNIQUE constraint makes the "claim" race-safe.
    version: 49,
    name: 'route_auth_totp_used',
    sql: `
      CREATE TABLE IF NOT EXISTS route_auth_totp_used (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        route_id INTEGER NOT NULL,
        token_hash TEXT NOT NULL,
        used_at INTEGER NOT NULL,
        UNIQUE(route_id, token_hash)
      );
      CREATE INDEX IF NOT EXISTS idx_route_auth_totp_used_at ON route_auth_totp_used(used_at);
    `,
  },
  {
    // A service bundle groups routes that expose one host under one domain
    // (e.g. an HTTP route plus an SSH port-forward). The domain lives here
    // as a label for L4 members with tls_mode='none', which keep domain=NULL
    // in the routes table. The unique-domain index is narrowed to HTTP rows
    // so an HTTP route and L4 port-forwards may share one domain.
    version: 50,
    name: 'service_bundles',
    sql: `
      CREATE TABLE IF NOT EXISTS service_bundles (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        domain TEXT,
        description TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      ALTER TABLE routes ADD COLUMN bundle_id INTEGER;
      CREATE INDEX IF NOT EXISTS idx_routes_bundle ON routes(bundle_id);
      DROP INDEX IF EXISTS idx_routes_domain_unique;
      CREATE UNIQUE INDEX IF NOT EXISTS idx_routes_domain_unique
        ON routes(domain)
        WHERE domain IS NOT NULL AND domain != ''
          AND (route_type = 'http' OR route_type IS NULL);
    `,
    detect: (db) => hasColumn(db, 'routes', 'bundle_id'),
  },
  {
    // One-time full-table backfill: existing rows → external_enabled = 1 (preserve prior behaviour); new rows default to 0.
    version: 51,
    name: 'route_external_exposure',
    sql: `
      ALTER TABLE routes ADD COLUMN external_enabled INTEGER NOT NULL DEFAULT 0;
      UPDATE routes SET external_enabled = 1;
    `,
    detect: (db) => hasColumn(db, 'routes', 'external_enabled'),
  },
  {
    version: 52,
    name: 'route_external_block_response',
    sql: `
      ALTER TABLE routes ADD COLUMN external_block_action TEXT NOT NULL DEFAULT 'inherit';
      ALTER TABLE routes ADD COLUMN external_block_body TEXT;
      ALTER TABLE routes ADD COLUMN external_block_redirect_url TEXT;
    `,
    detect: (db) => hasColumn(db, 'routes', 'external_block_action'),
  },
  {
    version: 53,
    name: 'rdp_routes_protocol_generalization',
    sql: `
      ALTER TABLE rdp_routes ADD COLUMN protocol TEXT DEFAULT 'rdp';
      ALTER TABLE rdp_routes ADD COLUMN browser_enabled INTEGER DEFAULT 0;
      ALTER TABLE rdp_routes ADD COLUMN browser_enable_sftp INTEGER DEFAULT 0;
      ALTER TABLE rdp_routes ADD COLUMN sftp_host TEXT;
      ALTER TABLE rdp_routes ADD COLUMN sftp_port INTEGER;
      ALTER TABLE rdp_routes ADD COLUMN sftp_username TEXT;
      ALTER TABLE rdp_routes ADD COLUMN sftp_disable_download INTEGER DEFAULT 1;
      ALTER TABLE rdp_routes ADD COLUMN sftp_disable_upload INTEGER DEFAULT 1;
      ALTER TABLE rdp_routes ADD COLUMN browser_enable_audio INTEGER DEFAULT 0;
      ALTER TABLE rdp_routes ADD COLUMN audio_servername TEXT;
      ALTER TABLE rdp_routes ADD COLUMN browser_clipboard INTEGER DEFAULT 0;
    `,
    detect: (db) => hasColumn(db, 'rdp_routes', 'protocol'),
  },
  {
    version: 54,
    name: 'create_egress_routes',
    sql: `
      CREATE TABLE egress_routes (
        id                 INTEGER PRIMARY KEY AUTOINCREMENT,
        name               TEXT NOT NULL,
        device_id          INTEGER,
        near_peer_id       INTEGER,
        near_pool_id       INTEGER,
        vip_ip             TEXT NOT NULL,
        vip_prefix         INTEGER NOT NULL DEFAULT 24,
        lan_listen_port    INTEGER NOT NULL,
        target_route_id    INTEGER NOT NULL,
        allowed_source_ips TEXT NOT NULL DEFAULT '[]',
        enabled            INTEGER NOT NULL DEFAULT 1,
        created_at         TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at         TEXT NOT NULL DEFAULT (datetime('now'))
      );
      CREATE INDEX idx_egress_near_peer ON egress_routes(near_peer_id);
      CREATE INDEX idx_egress_near_pool ON egress_routes(near_pool_id);
    `,
    detect: (db) => tableExists(db, 'egress_routes'),
  },
  {
    version: 55,
    name: 'rdp_sessions_browser_columns',
    sql: `
      ALTER TABLE rdp_sessions ADD COLUMN protocol TEXT DEFAULT 'rdp';
      ALTER TABLE rdp_sessions ADD COLUMN via TEXT DEFAULT 'native';
    `,
    detect: (db) => hasColumn(db, 'rdp_sessions', 'via'),
  },
  {
    version: 56,
    name: 'rdp_routes_phase2b_columns',
    sql: `
      ALTER TABLE rdp_routes ADD COLUMN ssh_private_key_encrypted TEXT;
      ALTER TABLE rdp_routes ADD COLUMN ssh_passphrase_encrypted TEXT;
      ALTER TABLE rdp_routes ADD COLUMN sftp_password_encrypted TEXT;
      ALTER TABLE rdp_routes ADD COLUMN sftp_private_key_encrypted TEXT;
      ALTER TABLE rdp_routes ADD COLUMN sftp_passphrase_encrypted TEXT;
      ALTER TABLE rdp_routes ADD COLUMN rdp_disable_audio INTEGER DEFAULT NULL;
    `,
    detect: (db) => hasColumn(db, 'rdp_routes', 'sftp_passphrase_encrypted'),
  },
  {
    version: 57,
    name: 'egress_lan_port_unique',
    sql: `CREATE UNIQUE INDEX IF NOT EXISTS idx_egress_near_port_unique
    ON egress_routes(near_peer_id, lan_listen_port) WHERE enabled = 1 AND near_peer_id IS NOT NULL;`,
    detect: (db) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='index' AND name='idx_egress_near_port_unique'").get(),
  },
  {
    version: 58,
    name: 'create_domains_registry',
    sql: `CREATE TABLE IF NOT EXISTS domains (
      id              INTEGER PRIMARY KEY AUTOINCREMENT,
      domain          TEXT NOT NULL UNIQUE,
      status          TEXT NOT NULL DEFAULT 'pending',
      resolved_ip     TEXT,
      last_error      TEXT,
      verified_at     TEXT,
      last_checked_at TEXT,
      created_at      TEXT NOT NULL DEFAULT (datetime('now'))
    );`,
    detect: (db) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='domains'").get(),
  },
  {
    version: 59,
    name: 'peer_owner_user_id',
    // Peer → owner (users.id). NO inline REFERENCES: ALTER TABLE ADD COLUMN
    // silently ignores REFERENCES in some SQLite versions (see 'add_gateway_support').
    // FK semantics live in the service layer (validation + null-on-user-delete).
    sql: `
      ALTER TABLE peers ADD COLUMN user_id INTEGER;
      CREATE INDEX IF NOT EXISTS idx_peers_user_id ON peers(user_id);
    `,
    detect: (db) => hasColumn(db, 'peers', 'user_id'),
  },
  {
    version: 60,
    name: 'create_midea_devices',
    sql: `CREATE TABLE IF NOT EXISTS midea_devices (
      id               INTEGER PRIMARY KEY AUTOINCREMENT,
      name             TEXT NOT NULL,
      device_sn        TEXT NOT NULL UNIQUE,
      device_id        TEXT,
      ip               TEXT,
      port             INTEGER NOT NULL DEFAULT 6444,
      protocol_version INTEGER NOT NULL DEFAULT 3,
      token_enc        TEXT,
      key_enc          TEXT,
      model            TEXT,
      enabled          INTEGER NOT NULL DEFAULT 1,
      last_seen_at     TEXT,
      created_at       TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at       TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_midea_enabled ON midea_devices(enabled);`,
    detect: (db) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='midea_devices'").get(),
  },
  {
    version: 61,
    name: 'midea_devices_cloud_transport',
    sql: `ALTER TABLE midea_devices ADD COLUMN transport TEXT NOT NULL DEFAULT 'lan';
          ALTER TABLE midea_devices ADD COLUMN cloud_appliance_id TEXT;`,
    detect: (db) => hasColumn(db, 'midea_devices', 'transport'),
  },
  {
    version: 62,
    name: 'midea_device_owners',
    sql: `CREATE TABLE IF NOT EXISTS midea_device_owners (
      midea_device_id INTEGER NOT NULL,
      user_id         INTEGER NOT NULL,
      created_at      TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (midea_device_id, user_id)
    );
    CREATE INDEX IF NOT EXISTS idx_midea_owners_user ON midea_device_owners(user_id);`,
    detect: (db) => tableExists(db, 'midea_device_owners'),
  },
  {
    version: 64,
    name: 'create_smarthome',
    sql: `CREATE TABLE IF NOT EXISTS smarthome_gateways (
      id           INTEGER PRIMARY KEY AUTOINCREMENT,
      name         TEXT NOT NULL,
      route_id     INTEGER,
      api_key_enc  TEXT,
      enabled      INTEGER NOT NULL DEFAULT 1,
      last_seen_at TEXT,
      created_at   TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at   TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS smarthome_resources (
      id               INTEGER PRIMARY KEY AUTOINCREMENT,
      gateway_id       INTEGER NOT NULL,
      deconz_id        TEXT NOT NULL,
      deconz_type      TEXT NOT NULL,
      uniqueid         TEXT,
      kind             TEXT NOT NULL,
      name             TEXT,
      capabilities_json TEXT,
      enabled          INTEGER NOT NULL DEFAULT 1,
      created_at       TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at       TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_smarthome_resources_gw ON smarthome_resources(gateway_id);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_smarthome_resources_uniq ON smarthome_resources(gateway_id, deconz_type, deconz_id);
    CREATE TABLE IF NOT EXISTS smarthome_resource_owners (
      resource_id INTEGER NOT NULL,
      user_id     INTEGER NOT NULL,
      created_at  TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (resource_id, user_id)
    );
    CREATE INDEX IF NOT EXISTS idx_smarthome_owners_user ON smarthome_resource_owners(user_id);
    CREATE TABLE IF NOT EXISTS smarthome_rules (
      id                   INTEGER PRIMARY KEY AUTOINCREMENT,
      gateway_id           INTEGER NOT NULL,
      name                 TEXT NOT NULL,
      enabled              INTEGER NOT NULL DEFAULT 1,
      definition_json      TEXT NOT NULL,
      deconz_rule_id       TEXT,
      deconz_schedule_id   TEXT,
      deconz_clip_sensor_id TEXT,
      created_at           TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at           TEXT NOT NULL DEFAULT (datetime('now'))
    );`,
    detect: (db) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='smarthome_gateways'").get(),
  },
  {
    version: 63,
    name: 'backfill_domain_service_bundles',
    // One-time tidy: turn pre-existing loose domain groups (>=2 routes sharing a
    // domain, none yet bundled, RDP-linked L4s excluded) into service bundles so
    // they gain the same container behaviour as auto-promoted ones.
    sql: `
      INSERT INTO service_bundles (name, domain)
      SELECT domain, domain FROM routes
      WHERE domain IS NOT NULL AND domain != ''
        AND id NOT IN (SELECT gateway_l4_route_id FROM rdp_routes WHERE gateway_l4_route_id IS NOT NULL)
      GROUP BY domain
      HAVING COUNT(*) >= 2 AND SUM(CASE WHEN bundle_id IS NOT NULL THEN 1 ELSE 0 END) = 0;

      UPDATE routes SET bundle_id = (
        SELECT sb.id FROM service_bundles sb WHERE sb.domain = routes.domain
      )
      WHERE bundle_id IS NULL
        AND domain IS NOT NULL AND domain != ''
        AND id NOT IN (SELECT gateway_l4_route_id FROM rdp_routes WHERE gateway_l4_route_id IS NOT NULL)
        AND (SELECT COUNT(*) FROM service_bundles sb2 WHERE sb2.domain = routes.domain) = 1;`,
  },
  {
    version: 65,
    name: 'smarthome_resources_state',
    sql: `ALTER TABLE smarthome_resources ADD COLUMN state_json TEXT;`,
    detect: (db) => hasColumn(db, 'smarthome_resources', 'state_json'),
  },
  {
    version: 66,
    name: 'skoda_integration',
    sql: `CREATE TABLE IF NOT EXISTS skoda_accounts (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      email         TEXT NOT NULL UNIQUE,
      password_enc  TEXT NOT NULL,
      session_enc   TEXT,
      status        TEXT NOT NULL DEFAULT 'ok',
      status_detail TEXT,
      backoff_min   INTEGER NOT NULL DEFAULT 0,
      next_retry_at TEXT,
      created_at    TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at    TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS skoda_vehicles (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      account_id  INTEGER NOT NULL,
      vin         TEXT NOT NULL UNIQUE,
      name        TEXT,
      model       TEXT,
      state_json  TEXT,
      image       BLOB,
      image_url   TEXT,
      fetched_at  TEXT,
      created_at  TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_skoda_vehicles_account ON skoda_vehicles(account_id);
    CREATE TABLE IF NOT EXISTS skoda_vehicle_owners (
      skoda_vehicle_id INTEGER NOT NULL,
      user_id          INTEGER NOT NULL,
      created_at       TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (skoda_vehicle_id, user_id)
    );
    CREATE INDEX IF NOT EXISTS idx_skoda_owners_user ON skoda_vehicle_owners(user_id);`,
    detect: (db) => tableExists(db, 'skoda_accounts'),
  },
  {
    version: 67,
    name: 'skoda_account_spin',
    sql: `ALTER TABLE skoda_accounts ADD COLUMN spin_enc TEXT;`,
    detect: (db) => hasColumn(db, 'skoda_accounts', 'spin_enc'),
  },
  {
    version: 68,
    name: 'zones_hosts',
    // Domain zones, step 1: every route gets a host (service_bundles row) and
    // every host is linked to its zone (domains row) by LONGEST suffix match.
    // No inline REFERENCES (see 'peer_owner_user_id'); no unique index on
    // (domain_id, subdomain) either — a legacy duplicate would block the boot.
    // Uniqueness is enforced in services/hosts.js, the boot reconcile
    // (domainZones.reconcile) logs leftovers. Every statement is guarded so a
    // second run is a no-op.
    //
    // Step 1 (host per unbundled, non-RDP route) uses the same fqdn semantics
    // as the runtime (hosts.assignRoute), so no (zone, subdomain) duplicates
    // appear: a route whose domain equals an existing host's domain joins it
    // (L4 always; HTTP only if that host has no HTTP entry yet), remaining
    // routes sharing a domain get ONE new host, routes without domain one each.
    // New host ids are pre-computed in a temp table so the route → host link
    // needs no name matching. The base id respects sqlite_sequence:
    // service_bundles is AUTOINCREMENT, ids of deleted bundles are never reused.
    sql: `
      ALTER TABLE service_bundles ADD COLUMN domain_id INTEGER;
      ALTER TABLE service_bundles ADD COLUMN subdomain TEXT;
      ALTER TABLE service_bundles ADD COLUMN template TEXT;
      ALTER TABLE service_bundles ADD COLUMN gateway_override INTEGER NOT NULL DEFAULT 0;
      CREATE INDEX IF NOT EXISTS idx_bundles_domain ON service_bundles(domain_id, subdomain);

      UPDATE routes SET bundle_id = (
        SELECT MIN(sb.id) FROM service_bundles sb WHERE lower(sb.domain) = lower(routes.domain)
      )
      WHERE bundle_id IS NULL AND domain IS NOT NULL AND domain != ''
        AND id NOT IN (SELECT gateway_l4_route_id FROM rdp_routes WHERE gateway_l4_route_id IS NOT NULL)
        AND EXISTS (SELECT 1 FROM service_bundles sb WHERE lower(sb.domain) = lower(routes.domain))
        AND (route_type = 'l4' OR NOT EXISTS (
              SELECT 1 FROM routes h
              WHERE h.route_type != 'l4'
                AND h.bundle_id = (SELECT MIN(sb.id) FROM service_bundles sb WHERE lower(sb.domain) = lower(routes.domain))));

      DROP TABLE IF EXISTS temp._zones_groups;
      CREATE TEMP TABLE _zones_groups AS
      SELECT r.id AS route_id,
             CASE WHEN r.domain IS NOT NULL AND r.domain != '' THEN 'd:' || lower(r.domain)
                  ELSE 'r:' || r.id END AS gkey
      FROM routes r
      WHERE r.bundle_id IS NULL
        AND r.id NOT IN (SELECT gateway_l4_route_id FROM rdp_routes WHERE gateway_l4_route_id IS NOT NULL);

      DROP TABLE IF EXISTS temp._zones_new_hosts;
      CREATE TEMP TABLE _zones_new_hosts AS
      SELECT gkey, MIN(route_id) AS lead_id,
             max(COALESCE((SELECT MAX(id) FROM service_bundles), 0),
                 COALESCE((SELECT seq FROM sqlite_sequence WHERE name = 'service_bundles'), 0))
               + ROW_NUMBER() OVER (ORDER BY MIN(route_id)) AS host_id
      FROM _zones_groups
      GROUP BY gkey;

      INSERT INTO service_bundles (id, name, domain)
      SELECT n.host_id,
             substr(COALESCE(NULLIF(TRIM(r.description), ''), NULLIF(r.domain, ''),
                             'Port ' || r.l4_listen_port, 'Route ' || r.id), 1, 120),
             NULLIF(lower(r.domain), '')
      FROM _zones_new_hosts n JOIN routes r ON r.id = n.lead_id;

      UPDATE routes SET bundle_id = (
        SELECT n.host_id FROM _zones_groups g JOIN _zones_new_hosts n ON n.gkey = g.gkey
        WHERE g.route_id = routes.id
      )
      WHERE id IN (SELECT route_id FROM _zones_groups);

      DROP TABLE temp._zones_new_hosts;
      DROP TABLE temp._zones_groups;

      UPDATE service_bundles SET domain_id = (
        SELECT d.id FROM domains d
        WHERE lower(service_bundles.domain) = d.domain
           OR (length(service_bundles.domain) > length(d.domain)
               AND substr(lower(service_bundles.domain), -length(d.domain) - 1) = '.' || d.domain)
        ORDER BY length(d.domain) DESC LIMIT 1
      )
      WHERE domain_id IS NULL AND domain IS NOT NULL AND domain != '';

      UPDATE service_bundles SET subdomain = (
        SELECT CASE WHEN lower(service_bundles.domain) = d.domain THEN '@'
                    ELSE substr(lower(service_bundles.domain), 1,
                                length(service_bundles.domain) - length(d.domain) - 1)
               END
        FROM domains d WHERE d.id = service_bundles.domain_id
      )
      WHERE domain_id IS NOT NULL AND subdomain IS NULL;`,
    detect: (db) => hasColumn(db, 'service_bundles', 'domain_id'),
  },
  {
    version: 69,
    name: 'zones_gateway',
    // Domain zones, step 2: one gateway (target triple) and one default
    // access mode per zone, backfilled from the most common target of the
    // zone's entries. Mapping routes → zone target:
    //   target_kind='gateway' + target_pool_id  → ('pool', NULL, pool)
    //   target_kind='gateway'                   → ('gateway', home peer, NULL)
    //   target_kind='peer' / NULL               → ('peer', peer_id, NULL)
    // "home peer" = COALESCE(original_peer_id, target_peer_id): a route that
    // is mid-failover (gatewayHealth pivot) still belongs to its home gateway.
    // Hosts whose entries use another target than their zone are flagged
    // gateway_override = 1 (never silently re-targeted).
    sql: `
      ALTER TABLE domains ADD COLUMN gateway_kind TEXT;
      ALTER TABLE domains ADD COLUMN gateway_peer_id INTEGER;
      ALTER TABLE domains ADD COLUMN gateway_pool_id INTEGER;
      ALTER TABLE domains ADD COLUMN default_external_enabled INTEGER NOT NULL DEFAULT 0;

      DROP TABLE IF EXISTS temp._zones_targets;
      CREATE TEMP TABLE _zones_targets AS
      SELECT r.id AS route_id, sb.id AS host_id, sb.domain_id AS domain_id,
             CASE WHEN r.target_kind = 'gateway' AND r.target_pool_id IS NOT NULL THEN 'pool'
                  WHEN r.target_kind = 'gateway' THEN 'gateway'
                  ELSE 'peer' END AS kind,
             CASE WHEN r.target_kind = 'gateway' AND r.target_pool_id IS NOT NULL THEN NULL
                  WHEN r.target_kind = 'gateway' THEN COALESCE(r.original_peer_id, r.target_peer_id)
                  ELSE r.peer_id END AS peer_id,
             CASE WHEN r.target_kind = 'gateway' THEN r.target_pool_id END AS pool_id,
             r.external_enabled AS external_enabled
      FROM routes r JOIN service_bundles sb ON sb.id = r.bundle_id
      WHERE sb.domain_id IS NOT NULL;

      DROP TABLE IF EXISTS temp._zones_winner;
      CREATE TEMP TABLE _zones_winner AS
      SELECT domain_id, kind, peer_id, pool_id FROM (
        SELECT domain_id, kind, peer_id, pool_id,
               ROW_NUMBER() OVER (PARTITION BY domain_id ORDER BY COUNT(*) DESC, MIN(route_id)) AS rn
        FROM _zones_targets
        GROUP BY domain_id, kind, peer_id, pool_id
      ) WHERE rn = 1;

      UPDATE domains SET
        gateway_kind    = (SELECT w.kind    FROM _zones_winner w WHERE w.domain_id = domains.id),
        gateway_peer_id = (SELECT w.peer_id FROM _zones_winner w WHERE w.domain_id = domains.id),
        gateway_pool_id = (SELECT w.pool_id FROM _zones_winner w WHERE w.domain_id = domains.id),
        default_external_enabled = (
          SELECT CASE WHEN 2 * SUM(CASE WHEN t.external_enabled = 1 THEN 1 ELSE 0 END) > COUNT(*)
                      THEN 1 ELSE 0 END
          FROM _zones_targets t WHERE t.domain_id = domains.id)
      WHERE gateway_kind IS NULL AND id IN (SELECT domain_id FROM _zones_winner);

      UPDATE service_bundles SET gateway_override = 1
      WHERE domain_id IS NOT NULL AND gateway_override = 0 AND EXISTS (
        SELECT 1 FROM _zones_targets t JOIN domains d ON d.id = t.domain_id
        WHERE t.host_id = service_bundles.id
          AND d.gateway_kind IS NOT NULL
          AND NOT (t.kind = d.gateway_kind
                   AND t.peer_id IS d.gateway_peer_id
                   AND t.pool_id IS d.gateway_pool_id)
      );

      DROP TABLE temp._zones_winner;
      DROP TABLE temp._zones_targets;`,
    detect: (db) => hasColumn(db, 'domains', 'gateway_kind'),
  },
  {
    version: 70,
    name: 'tls_guard',
    // TLS guard (docs/feature-tls-guard.md): the strict DNS check stores its
    // full result per domain; tls_status carries the per-hostname certificate
    // state fed by the preflight, Caddy's tls.log and the storage inventory.
    // Rows appear on the first event — a missing row means 'pending'.
    sql: `
      ALTER TABLE domains ADD COLUMN check_json TEXT;
      CREATE TABLE IF NOT EXISTS tls_status (
        host             TEXT PRIMARY KEY,
        state            TEXT NOT NULL DEFAULT 'pending',
        attempts         INTEGER NOT NULL DEFAULT 0,
        last_error       TEXT,
        last_error_code  TEXT,
        last_attempt_at  TEXT,
        next_retry_at    TEXT,
        paused_at        TEXT,
        paused_reason    TEXT,
        preflight_json   TEXT,
        not_after        TEXT,
        issuer           TEXT,
        updated_at       TEXT NOT NULL DEFAULT (datetime('now'))
      );`,
    detect: (db) => hasColumn(db, 'domains', 'check_json'),
  },
  {
    version: 71,
    name: 'hsts',
    // HSTS per host (docs/feature-hsts.md): the Strict-Transport-Security
    // header is a setting of the HTTP entry (routes); a zone carries a
    // default for new entries as JSON ({enabled, max_age, include_subdomains,
    // preload}) or NULL (= off).
    sql: `
      ALTER TABLE routes ADD COLUMN hsts_enabled INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE routes ADD COLUMN hsts_max_age INTEGER NOT NULL DEFAULT 31536000;
      ALTER TABLE routes ADD COLUMN hsts_subdomains INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE routes ADD COLUMN hsts_preload INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE domains ADD COLUMN hsts_default TEXT;`,
    detect: (db) => hasColumn(db, 'routes', 'hsts_enabled'),
  },
  {
    version: 72,
    name: 'security_options',
    // Security options (docs/feature-security-options.md):
    //   A  host aliases      service_bundles.aliases (JSON array of labels
    //                        relative to the host fqdn), alias_mode redirect|serve
    //   B  backend TLS       routes.backend_tls_verify / _server_name / _ca_pem
    //   D  body limit        routes.max_body_mb (0 = unlimited)
    //   E  TLS profile       domains.tls_min_version '1.2' | '1.3'
    //   F  mTLS per route    routes.mtls_enabled / mtls_ca_pem / mtls_mode
    // v73 is reserved for admin 2FA.
    sql: `
      ALTER TABLE service_bundles ADD COLUMN aliases TEXT;
      ALTER TABLE service_bundles ADD COLUMN alias_mode TEXT NOT NULL DEFAULT 'redirect';
      ALTER TABLE routes ADD COLUMN backend_tls_verify INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE routes ADD COLUMN backend_tls_server_name TEXT;
      ALTER TABLE routes ADD COLUMN backend_tls_ca_pem TEXT;
      ALTER TABLE routes ADD COLUMN max_body_mb INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE domains ADD COLUMN tls_min_version TEXT NOT NULL DEFAULT '1.2';
      ALTER TABLE routes ADD COLUMN mtls_enabled INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE routes ADD COLUMN mtls_ca_pem TEXT;
      ALTER TABLE routes ADD COLUMN mtls_mode TEXT NOT NULL DEFAULT 'require';`,
    detect: (db) => hasColumn(db, 'routes', 'mtls_enabled'),
  },
  {
    version: 73,
    name: 'admin_2fa',
    // Admin two-factor login (docs/feature-admin-2fa.md): per-user TOTP secret
    // (encrypted like other secrets), activation flag, argon2-hashed recovery
    // codes, and the replay table for consumed codes (mirrors
    // route_auth_totp_used; `code` holds a SHA-256 of the 6-digit code).
    sql: `
      ALTER TABLE users ADD COLUMN totp_secret_enc TEXT;
      ALTER TABLE users ADD COLUMN totp_enabled INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE users ADD COLUMN totp_confirmed_at TEXT;
      ALTER TABLE users ADD COLUMN recovery_codes TEXT;
      CREATE TABLE IF NOT EXISTS admin_totp_used (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER NOT NULL,
        code TEXT NOT NULL,
        used_at INTEGER NOT NULL,
        UNIQUE(user_id, code)
      );
      CREATE INDEX IF NOT EXISTS idx_admin_totp_used_at ON admin_totp_used(used_at);`,
    detect: (db) => hasColumn(db, 'users', 'totp_enabled'),
  },
  {
    version: 74,
    name: 'waf',
    // Web Application Firewall (docs/feature-waf.md): Coraza + OWASP CRS per
    // HTTP route. waf_mode detect|block, waf_paranoia 1..4, waf_exclusions
    // JSON {rule_ids:[], paths:[]}. waf_events is filled by the audit-log
    // watcher (src/services/waf.js); action 'blocked' | 'detected'.
    sql: `
      ALTER TABLE routes ADD COLUMN waf_enabled INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE routes ADD COLUMN waf_mode TEXT NOT NULL DEFAULT 'detect';
      ALTER TABLE routes ADD COLUMN waf_paranoia INTEGER NOT NULL DEFAULT 1;
      ALTER TABLE routes ADD COLUMN waf_exclusions TEXT;
      CREATE TABLE IF NOT EXISTS waf_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts TEXT NOT NULL,
        host TEXT NOT NULL,
        route_id INTEGER,
        client_ip TEXT,
        method TEXT,
        uri TEXT,
        rule_id INTEGER,
        severity TEXT,
        message TEXT,
        action TEXT NOT NULL,
        tx_id TEXT,
        raw TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_waf_events_ts ON waf_events(ts);
      CREATE INDEX IF NOT EXISTS idx_waf_events_host ON waf_events(host, ts);`,
    detect: (db) => hasColumn(db, 'routes', 'waf_enabled'),
  },
  {
    version: 75,
    name: 'aurora_only',
    // Aurora is the only theme (docs/feature-aurora-only.md). Data only: the
    // stored choices are normalised so nothing hints at a removed theme; the
    // users.theme column stays (no DROP) and is ignored by the app.
    sql: `
      UPDATE settings SET value = 'aurora' WHERE key = 'default_theme';
      UPDATE users SET theme = 'aurora' WHERE theme IS NOT NULL;`,
  },
  {
    version: 76,
    name: 'ops_center',
    // Release B operations (docs/feature-release-b.md §6/§7):
    //   backup_targets          off-site backup destinations; config_enc holds
    //                           the whole per-type config as one GC_ENCRYPTION_KEY
    //                           ciphertext (secrets included), last_* = result
    //                           of the latest upload ('ok' | 'failed').
    //   users.last_seen_version "What's new": newest release the user dismissed.
    // v75 is Release A (aurora_only), v77 Release B security_center.
    sql: `
      CREATE TABLE IF NOT EXISTS backup_targets (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        type TEXT NOT NULL CHECK(type IN ('sftp','smb','s3','webdav')),
        config_enc TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        keep INTEGER NOT NULL DEFAULT 14,
        last_run_at TEXT,
        last_status TEXT,
        last_error TEXT,
        created_at TEXT NOT NULL
      );
      ALTER TABLE users ADD COLUMN last_seen_version TEXT;`,
    detect: (db) => hasColumn(db, 'users', 'last_seen_version'),
  },
  {
    version: 77,
    name: 'security_center',
    // Release B, security strand (docs/feature-release-b.md §2, §3, §13b):
    //   domains.waf_default             JSON {enabled, mode, paranoia} or NULL,
    //                                   inherited by new HTTP entries of the zone
    //   routes.waf_mode_changed_at      ISO time of the last waf_enabled/waf_mode
    //                                   change (WAF assistant: "detect since");
    //                                   backfilled from updated_at for routes that
    //                                   already have the WAF on (an upper bound —
    //                                   the assistant errs on "too early")
    //   routes.backend_tls_fingerprint  SHA-256 of the LAN certificate (64 hex,
    //                                   lower case), gateway routes with backend_https
    //   waf_bans                        scanner ban list (auto + manual)
    //   idx_waf_events_client           per-IP counting (ban, assistant)
    //   idx_waf_events_route            per-route analysis (assistant)
    sql: `
      ALTER TABLE domains ADD COLUMN waf_default TEXT;
      ALTER TABLE routes ADD COLUMN waf_mode_changed_at TEXT;
      ALTER TABLE routes ADD COLUMN backend_tls_fingerprint TEXT;
      UPDATE routes SET waf_mode_changed_at = strftime('%Y-%m-%dT%H:%M:%fZ', COALESCE(updated_at, created_at))
        WHERE waf_enabled = 1;
      CREATE TABLE IF NOT EXISTS waf_bans (
        ip TEXT PRIMARY KEY,
        reason TEXT,
        hits INTEGER,
        first_seen TEXT,
        banned_at TEXT,
        expires_at TEXT,
        manual INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS idx_waf_bans_expires ON waf_bans(expires_at);
      CREATE INDEX IF NOT EXISTS idx_waf_events_client ON waf_events(client_ip, ts);
      CREATE INDEX IF NOT EXISTS idx_waf_events_route ON waf_events(route_id, ts);`,
    detect: (db) => hasColumn(db, 'routes', 'backend_tls_fingerprint'),
  },
  {
    version: 78,
    name: 'l4_protection',
    // Package after 1.127.1, strand S1 (docs/feature-next-package.md §S1.3):
    // connection rate per source IP for a TCP/UDP entry. caddy-l4 cannot rate
    // limit itself; it logs every connection on the `layer4` logger, and
    // services/l4ConnGuard.js counts those lines and hands an offender to the
    // existing ban list (waf_bans, reason `l4_rate`).
    //   routes.l4_conn_limit     more than N connections from one source IP …
    //   routes.l4_conn_window_s  … within M seconds → ban
    // Both NULL = off, which is the default for every existing entry.
    sql: `
      ALTER TABLE routes ADD COLUMN l4_conn_limit INTEGER;
      ALTER TABLE routes ADD COLUMN l4_conn_window_s INTEGER;`,
    detect: (db) => hasColumn(db, 'routes', 'l4_conn_limit'),
  },
  {
    version: 79,
    name: 'entry_labels_on_demand',
    // Dashboard problems + entry labels (docs/feature-next-package.md S3 §2/§3):
    //   routes.on_demand  "nur bei Bedarf": the entry is meant to be off most of
    //                     the time — it never becomes a dashboard problem, it
    //                     only carries the note.
    //   routes.label      visible name of an entry ("SSH DS918+"); empty = the
    //                     old behaviour (port/target is the name).
    // Backfill: L4 entries carry a legacy `routes.domain` that is NOT the FQDN
    // of their host (SNI/naming leftover, e.g. ssh918.example.net on the
    // host nas2.example.net) — its first DNS label becomes the name
    // ("ssh918"). Entries whose domain IS the host FQDN keep an empty label.
    sql: `
      ALTER TABLE routes ADD COLUMN on_demand INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE routes ADD COLUMN label TEXT;
      UPDATE routes SET label = substr(domain, 1, instr(domain, '.') - 1)
        WHERE route_type = 'l4'
          AND domain IS NOT NULL AND domain != ''
          AND instr(domain, '.') > 1
          AND lower(domain) != lower(COALESCE((
                SELECT CASE
                         WHEN sb.subdomain IS NOT NULL AND sb.subdomain != '' AND d.domain IS NOT NULL
                           THEN (CASE WHEN sb.subdomain = '@' THEN d.domain ELSE sb.subdomain || '.' || d.domain END)
                         ELSE sb.domain
                       END
                  FROM service_bundles sb LEFT JOIN domains d ON d.id = sb.domain_id
                 WHERE sb.id = routes.bundle_id), ''));`,
    detect: (db) => hasColumn(db, 'routes', 'on_demand'),
  },
  {
    version: 80,
    name: 'backup_restore_test',
    // Restore test (docs/feature-next-package.md §S2.1): the result of
    // POST /settings/backup/targets/:id/verify per target. Nothing else is
    // written by a verify run — it only reads the newest remote archive.
    //   last_verify_at      ISO time of the last verify attempt
    //   last_verify_status  'ok' | 'warning' | 'failed'
    //   last_verify_detail  small JSON summary for the UI after a reload
    //                       ({file,size,created_at,gc_version,include_key,
    //                         counts,warnings} or {code,error} on failure)
    // v78 is the L4 protection strand, v79 the dashboard/labels strand.
    sql: `
      ALTER TABLE backup_targets ADD COLUMN last_verify_at TEXT;
      ALTER TABLE backup_targets ADD COLUMN last_verify_status TEXT;
      ALTER TABLE backup_targets ADD COLUMN last_verify_detail TEXT;`,
    detect: (db) => hasColumn(db, 'backup_targets', 'last_verify_at'),
  },
  {
    version: 81,
    name: 'create_client_enrollment_codes',
    // One-scan app setup (services/clientEnrollment.js): the admin issues a
    // short-lived code, the Android app trades it for a ready API token bound
    // to the peer. Same storage model as gateway_pairing_codes (v40): only
    // the SHA-256 hash at rest, single-active per peer, 10-min TTL, one-shot.
    //   peer_id   target peer; NULL = a new peer is created on redeem
    //   user_id   owner whose role caps the token scopes (NULL = no owner)
    //   scopes    JSON array chosen by the admin at issue time
    //   token_id  the api_tokens row minted on redeem (audit)
    // api_tokens.enrolled marks tokens minted by a redeem, so re-enrolling a
    // peer can revoke the previous app token without touching hand-made ones.
    sql: `
      CREATE TABLE IF NOT EXISTS client_enrollment_codes (
        code_hash TEXT PRIMARY KEY,
        peer_id INTEGER REFERENCES peers(id) ON DELETE CASCADE,
        user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
        scopes TEXT NOT NULL,
        machine_binding INTEGER NOT NULL DEFAULT 0,
        expires_at INTEGER NOT NULL,
        consumed_at INTEGER,
        consumed_from_ip TEXT,
        token_id INTEGER,
        created_at INTEGER NOT NULL DEFAULT (CAST(strftime('%s','now') AS INTEGER) * 1000)
      );
      CREATE INDEX IF NOT EXISTS idx_client_enrollment_codes_peer ON client_enrollment_codes(peer_id);
      CREATE INDEX IF NOT EXISTS idx_client_enrollment_codes_expires ON client_enrollment_codes(expires_at);
      ALTER TABLE api_tokens ADD COLUMN enrolled INTEGER NOT NULL DEFAULT 0;`,
    detect: (db) => tableExists(db, 'client_enrollment_codes') && hasColumn(db, 'api_tokens', 'enrolled'),
  },
  {
    version: 82,
    name: 'enrollment_codes_for_any_token',
    // Setup codes replace showing the raw API token (services/clientEnrollment.js
    // createTokenCode): the token wizard stores the token's parameters on the
    // code and the token is only minted when a client or script redeems it.
    //   kind                   'device' (v81 app setup) | 'token' (wizard)
    //   token_name             name of the token to mint
    //   token_expires_at       expiry of the minted token (ISO), NULL = none
    //   split_tunnel_override  JSON preset for the minted token, NULL = none
    sql: `
      ALTER TABLE client_enrollment_codes ADD COLUMN kind TEXT NOT NULL DEFAULT 'device';
      ALTER TABLE client_enrollment_codes ADD COLUMN token_name TEXT;
      ALTER TABLE client_enrollment_codes ADD COLUMN token_expires_at TEXT;
      ALTER TABLE client_enrollment_codes ADD COLUMN split_tunnel_override TEXT;`,
    detect: (db) => hasColumn(db, 'client_enrollment_codes', 'kind'),
  },
  {
    version: 83,
    name: 'client_update_channels',
    // Server-controlled client updates (services/clientUpdates.js):
    //   update_channel   'stable' | 'beta' per peer, NULL = global default
    //                    (setting client_update.default_channel). Only an
    //                    admin session can change it — the client never
    //                    picks its channel itself.
    //   client_version   last version the client reported (update check /
    //                    X-Client-Version header), e.g. '1.22.3'
    //   client_product   'pro' | 'community' | 'android' (NULL = unknown)
    //   client_platform  'windows' | 'android' | … (NULL = unknown)
    //   client_seen_at   when the version was last reported (UTC, SQLite
    //                    datetime format like updated_at)
    // The per-product minimum versions live in settings
    // (client_update.min_version.pro / .community), no table needed.
    sql: `
      ALTER TABLE peers ADD COLUMN update_channel TEXT;
      ALTER TABLE peers ADD COLUMN client_version TEXT;
      ALTER TABLE peers ADD COLUMN client_product TEXT;
      ALTER TABLE peers ADD COLUMN client_platform TEXT;
      ALTER TABLE peers ADD COLUMN client_seen_at TEXT;`,
    detect: (db) => hasColumn(db, 'peers', 'update_channel') && hasColumn(db, 'peers', 'client_seen_at'),
  },
  {
    version: 84,
    name: 'admin_passkeys',
    // Passkey (WebAuthn) login for the admin UI (docs/feature-admin-passkeys.md).
    //   users.webauthn_user_id  random 32-byte user handle (base64url) handed to
    //                           authenticators as user.id — never the DB id, so
    //                           a discoverable credential carries no account
    //                           number; NULL until the first passkey is added.
    //   admin_passkeys          one row per registered credential:
    //     credential_id   base64url credential id (as sent by the browser)
    //     public_key      COSE public key (BLOB, as verified at registration)
    //     sign_count      last signature counter; a regression is rejected
    //     transports      JSON array of hints (usb, nfc, ble, internal, hybrid)
    //     aaguid / device_type / backed_up   informational (list view)
    sql: `
      ALTER TABLE users ADD COLUMN webauthn_user_id TEXT;
      CREATE UNIQUE INDEX IF NOT EXISTS idx_users_webauthn_user_id ON users(webauthn_user_id);
      CREATE TABLE IF NOT EXISTS admin_passkeys (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        credential_id TEXT NOT NULL UNIQUE,
        public_key BLOB NOT NULL,
        sign_count INTEGER NOT NULL DEFAULT 0,
        transports TEXT,
        name TEXT NOT NULL,
        aaguid TEXT,
        device_type TEXT,
        backed_up INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        last_used_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_admin_passkeys_user ON admin_passkeys(user_id);`,
    detect: (db) => tableExists(db, 'admin_passkeys') && hasColumn(db, 'users', 'webauthn_user_id'),
  },
  {
    version: 85,
    name: 'create_support_bundles',
    // Support bundles (services/supportBundles.js): redacted diagnostics a
    // client uploads after the user confirmed it. The bundle itself lives on
    // disk (<support dir>/<peer_id>/<file_name>, gzip), this row is the index.
    //   size_bytes      stored (gzip) size
    //   json_bytes      uncompressed JSON size
    //   client_*/os     copied from the bundle for the admin list
    //   reason          'user' | 'admin_request'
    // peers.support_bundle_requested_at: an admin asked the device for a
    // bundle; heartbeat / peer-info answer supportBundleRequested until the
    // next upload (or until the admin withdraws the request).
    sql: `
      CREATE TABLE IF NOT EXISTS support_bundles (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        peer_id INTEGER NOT NULL REFERENCES peers(id) ON DELETE CASCADE,
        file_name TEXT NOT NULL,
        size_bytes INTEGER NOT NULL,
        json_bytes INTEGER NOT NULL,
        client_version TEXT,
        client_product TEXT,
        client_platform TEXT,
        os TEXT,
        reason TEXT NOT NULL DEFAULT 'user',
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      CREATE INDEX IF NOT EXISTS idx_support_bundles_peer ON support_bundles(peer_id, created_at);
      ALTER TABLE peers ADD COLUMN support_bundle_requested_at TEXT;`,
    detect: (db) => tableExists(db, 'support_bundles') && hasColumn(db, 'peers', 'support_bundle_requested_at'),
  },
  {
    version: 86,
    name: 'client_policies',
    // Client policies (services/clientPolicy.js): what the clients enforce
    // locally (kill switch, auto-connect, autostart, allowed split-tunnel
    // modes, settings / server lock). JSON with only the overridden fields,
    // NULL = inherit everything. Resolution: defaults <- global (setting
    // client_policy) <- peer group <- peer. Admin session only.
    sql: `
      ALTER TABLE peer_groups ADD COLUMN client_policy TEXT;
      ALTER TABLE peers ADD COLUMN client_policy TEXT;`,
    detect: (db) => hasColumn(db, 'peer_groups', 'client_policy') && hasColumn(db, 'peers', 'client_policy'),
  },
  {
    version: 87,
    name: 'notification_recipient',
    // One recipient for every notification mail (services/notifications.js).
    //   notifications.email   alerts.email + monitoring.alert_email, merged
    //                         (both kept when they differ, comma separated)
    //   alerts.email_events   the two switches that had their own key become
    //                         rows of the event list: monitoring.email_alerts
    //                         → route_down/route_up, notify.update_email
    //                         (default on) → the update mails. The backup
    //                         failure mail went to alerts.email unconditionally,
    //                         so autobackup_failed is added when one was set.
    // The old keys are dropped; recipient() reads them once more when a backup
    // from before this migration is restored. Duplicates in the list are
    // harmless (parseList deduplicates).
    sql: `
      INSERT INTO settings (key, value, updated_at)
        SELECT 'notifications.email',
          CASE
            WHEN a <> '' AND m <> '' AND lower(a) <> lower(m) THEN a || ', ' || m
            WHEN a <> '' THEN a
            ELSE m
          END,
          datetime('now')
        FROM (SELECT
          TRIM(COALESCE((SELECT value FROM settings WHERE key = 'alerts.email'), '')) AS a,
          TRIM(COALESCE((SELECT value FROM settings WHERE key = 'monitoring.alert_email'), '')) AS m)
        WHERE NOT EXISTS (SELECT 1 FROM settings WHERE key = 'notifications.email');
      INSERT OR IGNORE INTO settings (key, value) VALUES ('alerts.email_events', '');
      UPDATE settings SET value = value || ',route_down,route_up'
        WHERE key = 'alerts.email_events'
          AND (SELECT value FROM settings WHERE key = 'monitoring.email_alerts') = 'true';
      UPDATE settings SET value = value || ',update_installed,update_rolled_back,update_failed'
        WHERE key = 'alerts.email_events'
          AND COALESCE((SELECT value FROM settings WHERE key = 'notify.update_email'), 'true') <> 'false';
      UPDATE settings SET value = value || ',autobackup_failed'
        WHERE key = 'alerts.email_events'
          AND TRIM(COALESCE((SELECT value FROM settings WHERE key = 'alerts.email'), '')) <> '';
      UPDATE settings SET value = TRIM(value, ',') WHERE key = 'alerts.email_events';
      DELETE FROM settings
        WHERE key IN ('alerts.email', 'monitoring.alert_email', 'monitoring.email_alerts', 'notify.update_email');`,
    detect: (db) => tableExists(db, 'settings') && !!db.prepare("SELECT 1 FROM settings WHERE key = 'notifications.email'").get(),
  },
  {
    version: 88,
    name: 'add_machine_bound_at',
    // When a token was bound to its device (machine binding): set with the
    // fingerprint in tokens.bindMachineFingerprint (client request or setup
    // code), cleared by the admin reset. Tokens bound before this migration
    // keep NULL (the Users page then shows no "since").
    sql: 'ALTER TABLE api_tokens ADD COLUMN machine_bound_at TEXT;',
    detect: (db) => hasColumn(db, 'api_tokens', 'machine_bound_at'),
  },
  {
    version: 89,
    name: 'users_self_service',
    // Users page redesign + "Mein Bereich" (member self-service area).
    //   users.self_service_enabled  a member ('user' role) may log in to the
    //                               web UI and sees only /me and /profile.
    //                               Opt-in per member (invitation link).
    //                               Members with a real password from before
    //                               (e.g. a demoted admin) keep their login.
    //   users.self_enroll_enabled   the member may create a setup code for
    //                               an own new device on /me (default off)
    //   users.must_change_password  the next login asks for a new password
    //                               before the session is established
    //   users.password_changed_at   shown on the Users page
    //   user_invites                one-time invitation links (SHA-256 of the
    //                               token at rest, 72 h, single use)
    sql: `
      ALTER TABLE users ADD COLUMN self_service_enabled INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE users ADD COLUMN self_enroll_enabled INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE users ADD COLUMN must_change_password INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE users ADD COLUMN password_changed_at TEXT;
      UPDATE users SET self_service_enabled = 1 WHERE role = 'user' AND password_hash <> '!';
      CREATE TABLE IF NOT EXISTS user_invites (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        token_hash TEXT NOT NULL UNIQUE,
        expires_at INTEGER NOT NULL,
        used_at INTEGER,
        created_by INTEGER,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      CREATE INDEX IF NOT EXISTS idx_user_invites_user ON user_invites(user_id);`,
    detect: (db) => hasColumn(db, 'users', 'self_service_enabled') && tableExists(db, 'user_invites'),
  },
  {
    version: 90,
    name: 'portal_auto_login_shared_devices',
    // Portal redesign: automatic login on connect + shared devices.
    //   api_tokens.device_usage    'single' (default: the portal shows the
    //                              owner right away) | 'multi' (the portal
    //                              asks "Wer bist du?" and checks a PIN)
    //   device_users               who may pick themselves on a 'multi'
    //                              device (the token owner always may)
    //   users.portal_pin_hash      argon2 hash of the 4–6 digit portal PIN
    //   portal_tickets             one-time portal login links the apps
    //                              fetch after connecting (SHA-256 at rest,
    //                              60 s, single use)
    //   portal_pin_failures        PIN lockout per user and device
    //   portal.trust_owner_mapping now on by default ("Geräte-Besitzer
    //                              automatisch erkennen"); a stored '0' (the
    //                              admin switched it off) stays.
    sql: `
      ALTER TABLE api_tokens ADD COLUMN device_usage TEXT NOT NULL DEFAULT 'single';
      ALTER TABLE users ADD COLUMN portal_pin_hash TEXT;
      CREATE TABLE IF NOT EXISTS device_users (
        token_id INTEGER NOT NULL REFERENCES api_tokens(id) ON DELETE CASCADE,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        PRIMARY KEY (token_id, user_id)
      );
      CREATE INDEX IF NOT EXISTS idx_device_users_user ON device_users(user_id);
      CREATE TABLE IF NOT EXISTS portal_tickets (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ticket_hash TEXT NOT NULL UNIQUE,
        token_id INTEGER,
        peer_id INTEGER NOT NULL,
        user_id INTEGER,
        expires_at INTEGER NOT NULL,
        used_at INTEGER,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      CREATE INDEX IF NOT EXISTS idx_portal_tickets_expires ON portal_tickets(expires_at);
      CREATE TABLE IF NOT EXISTS portal_pin_failures (
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        peer_id INTEGER NOT NULL,
        failures INTEGER NOT NULL DEFAULT 0,
        locked_until INTEGER,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (user_id, peer_id)
      );
      INSERT OR IGNORE INTO settings (key, value) VALUES ('portal.trust_owner_mapping', '1');`,
    detect: (db) => hasColumn(db, 'api_tokens', 'device_usage') && hasColumn(db, 'users', 'portal_pin_hash')
      && tableExists(db, 'device_users') && tableExists(db, 'portal_tickets') && tableExists(db, 'portal_pin_failures'),
  },
  {
    version: 91,
    name: 'plugin_registry',
    // Plugin platform (docs/plugins.md). Code lives in <data>/plugins/<id>/<version>/,
    // each plugin's own data (SQLite file + files) in <data>/plugin-data/<id>/.
    //   plugins          the registry: manifest, signature state, whether the
    //                    administrator switched it on (enabled) and why it is
    //                    not running (status_reason, maintained by the runtime)
    //   plugin_licenses  third-party licence key (encrypted) + last check;
    //                    survives "Deinstallieren – Daten behalten"
    //   plugin_logs      the plugin's log (Protokoll tab), capped per plugin
    //   plugin_targets   home-network targets the administrator assigned to a
    //                    plugin (route, VPN peer or host) + the discovery grant
    //                    (target_id '@discovery'); kept with "Daten behalten"
    sql: `
      CREATE TABLE IF NOT EXISTS plugins (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        version TEXT NOT NULL,
        publisher TEXT NOT NULL,
        manifest TEXT NOT NULL,
        signature TEXT NOT NULL DEFAULT 'none',
        signer_key TEXT,
        enabled INTEGER NOT NULL DEFAULT 0,
        status_reason TEXT,
        installed_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      CREATE TABLE IF NOT EXISTS plugin_licenses (
        plugin_id TEXT PRIMARY KEY,
        key_encrypted TEXT,
        state TEXT,
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      CREATE TABLE IF NOT EXISTS plugin_logs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        plugin_id TEXT NOT NULL,
        level TEXT NOT NULL,
        message TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_plugin_logs_plugin ON plugin_logs(plugin_id, id);
      CREATE TABLE IF NOT EXISTS plugin_targets (
        plugin_id TEXT NOT NULL,
        target_id TEXT NOT NULL,
        idx INTEGER NOT NULL,
        assignment TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        PRIMARY KEY (plugin_id, target_id, idx)
      );`,
  },
  {
    version: 92,
    name: 'plugin_legacy_imports',
    // Built-in → plugin migration (docs/plugins.md, src/services/plugins/legacy.js):
    // when a first-party plugin imported the data of the built-in feature it
    // replaces (one row per plugin; runs counts re-imports). Removed with
    // "Alles löschen", so a fresh install is offered the import again.
    sql: `
      CREATE TABLE IF NOT EXISTS plugin_legacy_imports (
        plugin_id TEXT PRIMARY KEY,
        dataset TEXT NOT NULL,
        imported_at TEXT NOT NULL,
        counts TEXT,
        runs INTEGER NOT NULL DEFAULT 1
      );`,
    detect: (db) => tableExists(db, 'plugin_legacy_imports'),
  },
  {
    version: 93,
    name: 'notification_center',
    // Notification center (docs/feature-notification-center.md): push to the
    // own apps over a self-hosted SSE stream, no third-party service.
    //   notify_rules            one rule per catalogue row (event_id = row id,
    //                           e.g. 'gateway_state') or plugin topic
    //                           ('plugin:<id>:<topic>'); seeded lazily from
    //                           CATALOGUE + alerts.email_events on first read
    //                           (services/notify/rules.js)
    //   notifications           one message (title ≤ 120, body ≤ 1000, data
    //                           ≤ 4 KB). Server-side extras beyond the plan:
    //                           topic, count (bundling), silent (recovery
    //                           notice), target (JSON, for the recipients
    //                           label), release_at (held by delay_s), revoked_at,
    //                           email_state/email_due_at/email_sent_at (e-mail
    //                           fallback), meta (server-only JSON: the deferred
    //                           mail), updated_at
    //   notification_deliveries the queue per device (api_tokens.id); seq is the
    //                           SSE id, strictly monotonic per server; silent =
    //                           delivered inside the person's quiet hours
    //   notify_subscriptions    topics per person (portal), opt-in/opt-out
    //   notify_user_prefs       quiet hours + time zone per person
    //   notify_device_prefs     what the device reported (PUT /client/push/prefs
    //                           and the stream headers); a row means "this
    //                           device has a push-capable app"
    sql: `
      CREATE TABLE IF NOT EXISTS notify_rules (
        event_id TEXT PRIMARY KEY,
        priority TEXT NOT NULL DEFAULT 'normal',
        recipients TEXT NOT NULL DEFAULT '{"admins":true}',
        ch_app INTEGER NOT NULL DEFAULT 1,
        ch_email INTEGER NOT NULL DEFAULT 0,
        ch_webhook INTEGER NOT NULL DEFAULT 1,
        email_fallback_s INTEGER,
        delay_s INTEGER NOT NULL DEFAULT 0,
        bundle_s INTEGER NOT NULL DEFAULT 0,
        recovery TEXT NOT NULL DEFAULT 'silent',
        enabled INTEGER NOT NULL DEFAULT 1,
        updated_at TEXT
      );
      CREATE TABLE IF NOT EXISTS notifications (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        event_id TEXT NOT NULL,
        event_type TEXT,
        topic TEXT NOT NULL DEFAULT 'admin_notice',
        source TEXT NOT NULL,
        priority TEXT NOT NULL,
        title TEXT NOT NULL,
        body TEXT,
        data TEXT,
        collapse_key TEXT,
        count INTEGER NOT NULL DEFAULT 1,
        silent INTEGER NOT NULL DEFAULT 0,
        target TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT,
        expires_at TEXT,
        release_at TEXT,
        revoked_at TEXT,
        email_state TEXT,
        email_due_at TEXT,
        email_sent_at TEXT,
        meta TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_notifications_created ON notifications(created_at);
      CREATE INDEX IF NOT EXISTS idx_notifications_collapse ON notifications(collapse_key);
      CREATE TABLE IF NOT EXISTS notification_deliveries (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        notification_id INTEGER NOT NULL REFERENCES notifications(id) ON DELETE CASCADE,
        token_id INTEGER NOT NULL,
        user_id INTEGER,
        state TEXT NOT NULL DEFAULT 'queued',
        via TEXT,
        action TEXT,
        silent INTEGER NOT NULL DEFAULT 0,
        queued_at TEXT,
        sent_at TEXT,
        delivered_at TEXT,
        read_at TEXT,
        UNIQUE (notification_id, token_id)
      );
      CREATE INDEX IF NOT EXISTS idx_nd_token_state ON notification_deliveries(token_id, state);
      CREATE INDEX IF NOT EXISTS idx_nd_user ON notification_deliveries(user_id);
      CREATE TABLE IF NOT EXISTS notify_subscriptions (
        user_id INTEGER NOT NULL,
        topic TEXT NOT NULL,
        enabled INTEGER NOT NULL,
        PRIMARY KEY (user_id, topic)
      );
      CREATE TABLE IF NOT EXISTS notify_user_prefs (
        user_id INTEGER PRIMARY KEY,
        quiet_from TEXT,
        quiet_to TEXT,
        tz TEXT,
        critical_bypass INTEGER NOT NULL DEFAULT 1
      );
      CREATE TABLE IF NOT EXISTS notify_device_prefs (
        token_id INTEGER PRIMARY KEY,
        enabled INTEGER NOT NULL DEFAULT 1,
        mode TEXT,
        topics TEXT,
        platform TEXT,
        client_type TEXT,
        app_version TEXT,
        restricted INTEGER NOT NULL DEFAULT 0,
        via TEXT,
        last_seen_at TEXT,
        updated_at TEXT
      );`,
    detect: (db) => tableExists(db, 'notify_rules') && tableExists(db, 'notifications')
      && tableExists(db, 'notification_deliveries') && tableExists(db, 'notify_device_prefs'),
  },
  {
    version: 94,
    name: 'support_bundles_viewed',
    // Support bundle inbox (docs/feature-support-bundle.md "Admin-Oberfläche"):
    // a bundle is "neu" until an admin opened it in the viewer.
    //   viewed_at   first time an admin opened it (UTC, datetime('now') format)
    //   viewed_by   users.id of that admin (no FK: the user may be deleted later)
    //   user_id     the person whose app token uploaded it (api_tokens.user_id;
    //               NULL for old rows / unassigned tokens → the device owner is shown)
    // Existing bundles stay "neu" — nobody could look at them in the browser before.
    sql: `
      ALTER TABLE support_bundles ADD COLUMN viewed_at TEXT;
      ALTER TABLE support_bundles ADD COLUMN viewed_by INTEGER;
      ALTER TABLE support_bundles ADD COLUMN user_id INTEGER;
      CREATE INDEX IF NOT EXISTS idx_support_bundles_created ON support_bundles(created_at);`,
    detect: (db) => hasColumn(db, 'support_bundles', 'viewed_at') && hasColumn(db, 'support_bundles', 'viewed_by')
      && hasColumn(db, 'support_bundles', 'user_id'),
  },
  {
    version: 95,
    name: 'route_auth_app_login',
    // "Anmeldung aus den GateControl-Apps erlauben" (per route, opt-in): a
    // device that may see the route (GET /api/v1/client/services) opens it
    // from the app without the route-auth login page (one-time ticket,
    // services/routeAppTickets.js). Default off — existing routes keep their
    // login page.
    sql: 'ALTER TABLE route_auth ADD COLUMN app_login INTEGER NOT NULL DEFAULT 0;',
    detect: (db) => hasColumn(db, 'route_auth', 'app_login'),
  },
  {
    version: 96,
    name: 'route_app_tickets',
    // One-time tickets of POST /api/v1/client/services/:id/open, redeemed at
    // GET /route-auth/app/:ticket on the route's own domain. Only the SHA-256
    // of the ticket is stored; 60 s TTL, single use (used_at). expires_at /
    // used_at are epoch milliseconds (same as portal_tickets).
    sql: `
      CREATE TABLE IF NOT EXISTS route_app_tickets (
        ticket_hash TEXT PRIMARY KEY,
        route_id INTEGER NOT NULL,
        token_id INTEGER,
        user_id INTEGER,
        expires_at INTEGER NOT NULL,
        used_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_route_app_tickets_expires ON route_app_tickets(expires_at);`,
    detect: (db) => tableExists(db, 'route_app_tickets'),
  },
  {
    version: 97,
    name: 'user_location_sharing',
    // Location sharing on tap (docs/feature-device-location.md): the
    // administrator allows it per user (default on — the device owner still
    // has to switch it on in the app and tap the satellite button).
    sql: 'ALTER TABLE users ADD COLUMN location_sharing INTEGER NOT NULL DEFAULT 1;',
    detect: (db) => hasColumn(db, 'users', 'location_sharing'),
  },
  {
    version: 98,
    name: 'device_locations',
    // Positions a device sent on tap. peer_id = the device (cascade with the
    // peer), token_id / user_id = who sent it (user deletion removes the
    // rows in users.remove). lat/lng in degrees, accuracy/altitude in metres,
    // provider = Android provider name ('fused', 'gps', 'network'),
    // via = 'tunnel' | 'direct', captured_at = the device's fix time and
    // received_at = server time, both epoch milliseconds. The service keeps
    // the newest LOCATION_KEEP per peer and drops rows past the retention.
    sql: `
      CREATE TABLE IF NOT EXISTS device_locations (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        peer_id INTEGER NOT NULL REFERENCES peers(id) ON DELETE CASCADE,
        token_id INTEGER,
        user_id INTEGER,
        lat REAL NOT NULL,
        lng REAL NOT NULL,
        accuracy REAL,
        altitude REAL,
        provider TEXT,
        via TEXT,
        captured_at INTEGER NOT NULL,
        received_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_device_locations_peer ON device_locations(peer_id, received_at);
      CREATE INDEX IF NOT EXISTS idx_device_locations_user ON device_locations(user_id);`,
    detect: (db) => tableExists(db, 'device_locations'),
  },
  {
    version: 99,
    name: 'support_bundles_diagnosis',
    // Diagnosis assistant of the apps (docs/feature-client-diagnosis.md):
    // index copies for the inbox row and the notification — the start of the
    // user's problem description (redacted, max 300 chars; the bundle file
    // keeps the full text) and the diagnosis summary ('ok' | 'warn' | 'fail').
    sql: `
      ALTER TABLE support_bundles ADD COLUMN description TEXT;
      ALTER TABLE support_bundles ADD COLUMN diagnosis_summary TEXT;`,
    detect: (db) => hasColumn(db, 'support_bundles', 'description') && hasColumn(db, 'support_bundles', 'diagnosis_summary'),
  },
  {
    version: 100,
    name: 'kiosk_devices',
    // Kiosk devices (docs/feature-kiosk-devices.md): wall tablets that stay
    // signed in to the portal for 90 days (rolling) as one user.
    //   plugin_kiosk_users  which users a plugin with permissions.kiosk marks
    //                       as kiosk users (gc.kiosk.allow); a user is
    //                       eligible while a usable plugin lists them
    //   kiosk_pair_codes    one-time pairing codes (10 min), only the HMAC of
    //                       the code is stored
    //   kiosk_devices       paired devices, only the SHA-256 of the device
    //                       token (cookie gc_kiosk) is stored
    // Times are epoch milliseconds (like portal_tickets). Rows go with the
    // user (ON DELETE CASCADE). end_reason: 'revoked' | 'logout' | 'replaced'
    // | 'expired' once revoked_at is set.
    sql: `
      CREATE TABLE IF NOT EXISTS plugin_kiosk_users (
        plugin_id TEXT NOT NULL,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (plugin_id, user_id)
      );
      CREATE INDEX IF NOT EXISTS idx_plugin_kiosk_users_user ON plugin_kiosk_users(user_id);
      CREATE TABLE IF NOT EXISTS kiosk_pair_codes (
        code_hash TEXT PRIMARY KEY,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        created_by INTEGER,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        used_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_kiosk_pair_codes_user ON kiosk_pair_codes(user_id);
      CREATE TABLE IF NOT EXISTS kiosk_devices (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        token_hash TEXT NOT NULL UNIQUE,
        created_at INTEGER NOT NULL,
        created_by INTEGER,
        last_seen_at INTEGER,
        last_ip TEXT,
        user_agent TEXT,
        expires_at INTEGER NOT NULL,
        revoked_at INTEGER,
        end_reason TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_kiosk_devices_user ON kiosk_devices(user_id);`,
    detect: (db) => tableExists(db, 'kiosk_devices') && tableExists(db, 'kiosk_pair_codes') && tableExists(db, 'plugin_kiosk_users'),
  },
  {
    version: 101,
    name: 'user_avatars',
    // Profile pictures and favourite colours (docs/feature-avatars.md).
    //   user_avatars        one picture per user, stored as sent after
    //                       validation (PNG, JPEG or WebP, square, 64…512 px,
    //                       ≤ 96 KB — services/avatars.js). avatar_id is the
    //                       random part of the capability URL
    //                       /avatars/<avatar_id>.<ext>, new on every change.
    //                       Goes with the user (ON DELETE CASCADE).
    //   users.avatar_color  palette key of the favourite colour (ring colour
    //                       "at home"); NULL = derived from the user id.
    sql: `
      CREATE TABLE IF NOT EXISTS user_avatars (
        user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
        avatar_id TEXT NOT NULL UNIQUE,
        mime TEXT NOT NULL,
        data BLOB NOT NULL,
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      ALTER TABLE users ADD COLUMN avatar_color TEXT;`,
    detect: (db) => tableExists(db, 'user_avatars') && hasColumn(db, 'users', 'avatar_color'),
  },
  {
    version: 102,
    name: 'notify_media',
    // Pictures of plugin pushes (docs/plugins.md "Notifications",
    // services/notify/media.js).
    //   notify_media                  one picture of a gc.notify() call
    //                                 (PNG, JPEG or WebP, ≤ 300 KB, 32…2560
    //                                 px a side, stored as sent after header
    //                                 validation). id is the random part of
    //                                 the capability URL
    //                                 /notify-media/<id>.<ext>; expires_at
    //                                 (ISO UTC) = the push's ttl (24 h
    //                                 default, 7 days at most) — expired rows
    //                                 answer 404 and the hourly clean-up of
    //                                 the notification center deletes them.
    //   notifications.image_url       that path (relative), shown to the apps
    //   notifications.image_expires_at as imageUrl until the picture expires.
    sql: `
      CREATE TABLE IF NOT EXISTS notify_media (
        id TEXT PRIMARY KEY,
        mime TEXT NOT NULL,
        data BLOB NOT NULL,
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_notify_media_expires ON notify_media(expires_at);
      ALTER TABLE notifications ADD COLUMN image_url TEXT;
      ALTER TABLE notifications ADD COLUMN image_expires_at TEXT;`,
    detect: (db) => tableExists(db, 'notify_media') && hasColumn(db, 'notifications', 'image_url') && hasColumn(db, 'notifications', 'image_expires_at'),
  },
  {
    version: 103,
    name: 'plugin_media',
    // Plugin media and chat notifications (docs/plugins.md "Media" and
    // "Chat notifications", services/plugins/media.js).
    //   plugin_media          one uploaded file of a plugin declaring `media`
    //                         (picture, voice message, document). id is 32 hex
    //                         characters; the file itself lives in
    //                         <data>/plugin-media/<plugin>/<id[0..2]>/<id>,
    //                         encrypted (AES-256-GCM in 64 KiB chunks) with a
    //                         key of its own — key_enc is that key, wrapped
    //                         with a key derived from the server secret.
    //                         sha256 / bytes describe the plaintext.
    //                         ref_count 0 = not claimed by the plugin yet:
    //                         such a row is removed 24 h after created_at.
    //   notifications.kind    NULL for every notification so far, 'message'
    //                         for a chat notification (notifyTopics[].chat):
    //                         not in the inbox, title/body hidden from the
    //                         administrator, purged after the push retention.
    sql: `
      CREATE TABLE IF NOT EXISTS plugin_media (
        id TEXT PRIMARY KEY,
        plugin TEXT NOT NULL,
        owner_user_id INTEGER,
        mime TEXT NOT NULL,
        bytes INTEGER NOT NULL,
        sha256 TEXT NOT NULL,
        created_at TEXT NOT NULL,
        ref_count INTEGER NOT NULL DEFAULT 0,
        claimed_at TEXT,
        key_enc TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_plugin_media_plugin ON plugin_media(plugin);
      CREATE INDEX IF NOT EXISTS idx_plugin_media_unclaimed ON plugin_media(ref_count, created_at);
      ALTER TABLE notifications ADD COLUMN kind TEXT;`,
    detect: (db) => tableExists(db, 'plugin_media') && hasColumn(db, 'notifications', 'kind'),
  },
  {
    version: 104,
    name: 'client_layouts',
    // Order of the apps' Start and Familie tabs shared by the account
    // (GET/PUT /api/v1/client/layout, services/clientLayout.js). The
    // administrator picks where it applies — setting client_layout_scope
    // 'device' | 'user' (default) | 'global'.
    //   client_layouts   one stored layout. key 'user:<id>' (scope user) or
    //                    'global' (scope global); user_id is that person
    //                    (NULL for the global one — a person's row goes with
    //                    the account); layout is the JSON
    //                    { start, startHidden, familie, familieHidden }
    //                    (lists of entry ids); updated_at ISO UTC with
    //                    milliseconds; updated_by the account that saved it
    //                    (no FK: an administrator may be deleted later).
    sql: `
      CREATE TABLE IF NOT EXISTS client_layouts (
        key TEXT PRIMARY KEY,
        user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
        layout TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        updated_by INTEGER
      );`,
  },
  {
    version: 105,
    name: 'notify_action_calls',
    // `callback` buttons of plugin pushes (docs/plugins.md "Callback buttons",
    // services/plugins/notifyActions.js): the sending plugin's notifyAction
    // hook runs once per notification and action, whichever device or person
    // presses it first.
    //   notify_action_calls  one hook call: notification_id + action (the
    //                        callback id) are the key, user_id the person who
    //                        pressed it, created_at ISO UTC. Goes with the
    //                        notification (retention clean-up).
    sql: `
      CREATE TABLE IF NOT EXISTS notify_action_calls (
        notification_id INTEGER NOT NULL REFERENCES notifications(id) ON DELETE CASCADE,
        action TEXT NOT NULL,
        user_id INTEGER,
        created_at TEXT NOT NULL,
        PRIMARY KEY (notification_id, action)
      );`,
  },
  {
    version: 106,
    name: 'plugin_media_name',
    // Plugin media file names (docs/plugins.md "Media", since 1.190.0):
    //   plugin_media.name  the display / download name of a file
    //                      (gc.media.fetch opts.name, sanitised: no path, no
    //                      control characters, ≤ 200 characters) or NULL.
    //                      Sent as Content-Disposition filename when served.
    sql: `ALTER TABLE plugin_media ADD COLUMN name TEXT;`,
    detect: (db) => hasColumn(db, 'plugin_media', 'name'),
  },
  {
    version: 107,
    name: 'notify_routes',
    // Where notifications appear (docs/plugins.md "Notifications in chats",
    // services/notify/chatRoutes.js) — only while a sink plugin
    // (permissions.notifySink) is active; otherwise everything goes to the
    // inbox as before.
    //   notify_routes         one person's choice per topic: dest 'inbox' |
    //                         'own' (the sink's own chat of the source). No
    //                         row = 'inbox'. Goes with the account.
    //   notify_family_routes  the household's choice per topic: a row = this
    //                         topic goes to the family chat for everyone it
    //                         reaches. set_by the person who set it (admin or
    //                         family parent; NULL once that account is gone),
    //                         set_at ISO UTC.
    // Rows of a removed plugin stay harmless (its topics are no longer listed
    // and never published).
    sql: `
      CREATE TABLE IF NOT EXISTS notify_routes (
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        topic TEXT NOT NULL,
        dest TEXT NOT NULL CHECK (dest IN ('inbox', 'own')),
        updated_at TEXT NOT NULL,
        PRIMARY KEY (user_id, topic)
      );
      CREATE INDEX IF NOT EXISTS idx_notify_routes_topic ON notify_routes(topic, dest);
      CREATE TABLE IF NOT EXISTS notify_family_routes (
        topic TEXT PRIMARY KEY,
        set_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
        set_at TEXT NOT NULL
      );`,
  },
  {
    version: 108,
    name: 'plugin_public_links',
    // Public download links of plugins (docs/plugins.md "Public links",
    // services/plugins/publicLinks.js, since 1.193.0).
    //   plugin_public_links       one link: token_hash = SHA-256 of the token
    //                             (hex; the token itself only encrypted in
    //                             token_enc for gc.publicLinks.list), the
    //                             plugin it belongs to, the person who shares
    //                             (goes with the account), title / note,
    //                             expires_at ISO UTC, max_downloads per file
    //                             (NULL = unlimited), pin_hash (scrypt, NULL =
    //                             no PIN), pin_failures (5 → locked_at),
    //                             revoked_at, expired_at (the expiry was
    //                             noticed, hook publicLinkEvent 'expired').
    //                             Rows go 30 days after their end.
    //   plugin_public_link_files  its files in order: idx (1 …), the plugin's
    //                             media id, the download name, downloads,
    //                             last_download_at (a resumed download within
    //                             6 h is not counted again).
    sql: `
      CREATE TABLE IF NOT EXISTS plugin_public_links (
        token_hash TEXT PRIMARY KEY,
        token_enc TEXT NOT NULL,
        plugin TEXT NOT NULL,
        owner_user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
        title TEXT,
        note TEXT,
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        max_downloads INTEGER,
        pin_hash TEXT,
        pin_failures INTEGER NOT NULL DEFAULT 0,
        locked_at TEXT,
        revoked_at TEXT,
        expired_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_plugin_public_links_plugin ON plugin_public_links(plugin, owner_user_id);
      CREATE TABLE IF NOT EXISTS plugin_public_link_files (
        token_hash TEXT NOT NULL REFERENCES plugin_public_links(token_hash) ON DELETE CASCADE,
        idx INTEGER NOT NULL,
        media_id TEXT NOT NULL,
        name TEXT,
        downloads INTEGER NOT NULL DEFAULT 0,
        last_download_at TEXT,
        PRIMARY KEY (token_hash, idx)
      );
      CREATE INDEX IF NOT EXISTS idx_plugin_public_link_files_media ON plugin_public_link_files(media_id);`,
  },
  {
    version: 109,
    name: 'person_groups',
    // Person groups ("Gruppenverwaltung", docs/groups.md, services/groups.js):
    // teams, departments, projects, sites and the family — one set for access,
    // plugins and chats. Admin rights never come from a group.
    //   groups            one group: parent_id (NULL = top level, at most 3
    //                     levels, no cycles — services/groups.js), kind
    //                     'department' | 'team' | 'project' | 'site' |
    //                     'family', name unique per parent (case-insensitive,
    //                     idx_groups_parent_name), color '#rrggbb' or NULL,
    //                     source 'local' | 'directory:<id>' | 'plugin:<id>'
    //                     (non-local groups are read-only in the admin UI),
    //                     external_id (directory object id or the plugin's
    //                     key, unique per source), ends_at 'YYYY-MM-DD'
    //                     (projects: archived after that day), archived_at
    //                     ISO UTC (access ends, data kept).
    //   group_members     direct memberships: role member | lead | deputy |
    //                     admin (family: parent | child), source 'local' or
    //                     the group's own source (members that came with the
    //                     directory / plugin), added_by, added_at. Goes with
    //                     the group and with the account.
    //   group_invites     invitation links: token_hash = SHA-256 of the token
    //                     (the token itself is only shown once), role,
    //                     created_at / expires_at ISO UTC, max_uses / uses.
    //   route_group_acl   HTTP routes released for a group (access layer).
    //   rdp_routes.group_ids  JSON array of group ids, like user_ids.
    //   users.disabled_reason 'directory' | 'admin' | NULL — why an account
    //                     is disabled (directory sync).
    sql: `
      CREATE TABLE IF NOT EXISTS groups (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        parent_id INTEGER REFERENCES groups(id) ON DELETE RESTRICT,
        kind TEXT NOT NULL CHECK (kind IN ('department', 'team', 'project', 'site', 'family')),
        name TEXT NOT NULL,
        description TEXT,
        color TEXT,
        source TEXT NOT NULL DEFAULT 'local',
        external_id TEXT,
        ends_at TEXT,
        archived_at TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_groups_parent_name ON groups(COALESCE(parent_id, 0), lower(name));
      CREATE UNIQUE INDEX IF NOT EXISTS idx_groups_external ON groups(source, external_id) WHERE external_id IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_groups_parent ON groups(parent_id);
      CREATE TABLE IF NOT EXISTS group_members (
        group_id INTEGER NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        role TEXT NOT NULL DEFAULT 'member' CHECK (role IN ('member', 'lead', 'deputy', 'admin', 'parent', 'child')),
        source TEXT NOT NULL DEFAULT 'local',
        added_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
        added_at TEXT NOT NULL DEFAULT (datetime('now')),
        PRIMARY KEY (group_id, user_id)
      );
      CREATE INDEX IF NOT EXISTS idx_group_members_user ON group_members(user_id);
      CREATE TABLE IF NOT EXISTS group_invites (
        token_hash TEXT PRIMARY KEY,
        group_id INTEGER NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
        role TEXT NOT NULL DEFAULT 'member',
        created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        max_uses INTEGER,
        uses INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS idx_group_invites_group ON group_invites(group_id);
      CREATE TABLE IF NOT EXISTS route_group_acl (
        route_id INTEGER NOT NULL REFERENCES routes(id) ON DELETE CASCADE,
        group_id INTEGER NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
        PRIMARY KEY (route_id, group_id)
      );
      CREATE INDEX IF NOT EXISTS idx_route_group_acl_group ON route_group_acl(group_id);
      ALTER TABLE rdp_routes ADD COLUMN group_ids TEXT;
      ALTER TABLE users ADD COLUMN disabled_reason TEXT;`,
    detect: (db) => tableExists(db, 'groups') && hasColumn(db, 'rdp_routes', 'group_ids') && hasColumn(db, 'users', 'disabled_reason'),
  },
  {
    version: 110,
    name: 'directory_sync',
    // Directory sync and sign-in with the company account (docs/groups.md
    // "Verzeichnis-Abgleich und Anmeldung", services/directory/).
    //   directories        one connection: kind 'ad' | 'entra' | 'ldap', name,
    //                      config_json (non-secret settings: server, base DNs,
    //                      attribute mapping, tenant/client id, custom CA PEM),
    //                      secret_enc (bind password / Entra client secret,
    //                      utils/crypto encrypt — never returned by the API),
    //                      selected_groups (JSON [{ externalId, name, dn }]),
    //                      parent_group_id (optional local group the imported
    //                      groups are placed below), the switches enabled,
    //                      login_enabled, provision (create accounts),
    //                      deprovision (disable accounts), interval_min
    //                      (5–1440), state of the last run (last_sync_at,
    //                      last_full_sync_at, last_status, last_error) and
    //                      cursor (reserved for delta queries).
    //   directory_links    an account that belongs to a directory: the stable
    //                      external id (objectGUID / Entra object id /
    //                      entryUUID), login names (login_name, upn), the
    //                      current DN, e-mail, state 'active' | 'disabled'
    //                      and disabled_peer_ids (JSON: the VPN peers the sync
    //                      disabled — exactly these are enabled again).
    //                      One directory per account (user_id primary key).
    //   directory_conflicts a directory person whose e-mail address belongs to
    //                      an existing account that is not linked: status
    //                      'open' | 'merged' | 'separate' (the admin decides).
    //   directory_runs     one sync run: trigger, status 'running' | 'ok' |
    //                      'error' | 'pending' (mass-change guard stopped it,
    //                      the admin confirms or discards) | 'confirmed' |
    //                      'discarded', summary_json (counts), details_json
    //                      (names per change), plan_json (pending: the user
    //                      ids the run would disable), guard_reason, error.
    sql: `
      CREATE TABLE IF NOT EXISTS directories (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        kind TEXT NOT NULL CHECK (kind IN ('ad', 'entra', 'ldap')),
        name TEXT NOT NULL,
        config_json TEXT NOT NULL DEFAULT '{}',
        secret_enc TEXT,
        selected_groups TEXT NOT NULL DEFAULT '[]',
        parent_group_id INTEGER REFERENCES groups(id) ON DELETE SET NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        login_enabled INTEGER NOT NULL DEFAULT 0,
        provision INTEGER NOT NULL DEFAULT 1,
        deprovision INTEGER NOT NULL DEFAULT 1,
        interval_min INTEGER NOT NULL DEFAULT 15,
        last_sync_at TEXT,
        last_full_sync_at TEXT,
        last_status TEXT,
        last_error TEXT,
        cursor TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      CREATE TABLE IF NOT EXISTS directory_links (
        user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
        directory_id INTEGER NOT NULL REFERENCES directories(id) ON DELETE CASCADE,
        external_id TEXT NOT NULL,
        login_name TEXT,
        upn TEXT,
        dn TEXT,
        email TEXT,
        state TEXT NOT NULL DEFAULT 'active',
        disabled_peer_ids TEXT,
        linked_at TEXT NOT NULL DEFAULT (datetime('now')),
        last_seen_at TEXT,
        UNIQUE (directory_id, external_id)
      );
      CREATE INDEX IF NOT EXISTS idx_directory_links_login ON directory_links(lower(login_name));
      CREATE INDEX IF NOT EXISTS idx_directory_links_upn ON directory_links(lower(upn));
      CREATE TABLE IF NOT EXISTS directory_conflicts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        directory_id INTEGER NOT NULL REFERENCES directories(id) ON DELETE CASCADE,
        external_id TEXT NOT NULL,
        user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
        email TEXT,
        display_name TEXT,
        login_name TEXT,
        status TEXT NOT NULL DEFAULT 'open',
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        resolved_at TEXT,
        resolved_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
        UNIQUE (directory_id, external_id)
      );
      CREATE TABLE IF NOT EXISTS directory_runs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        directory_id INTEGER NOT NULL REFERENCES directories(id) ON DELETE CASCADE,
        trigger TEXT NOT NULL DEFAULT 'schedule',
        status TEXT NOT NULL DEFAULT 'running',
        started_at TEXT NOT NULL,
        finished_at TEXT,
        summary_json TEXT,
        details_json TEXT,
        plan_json TEXT,
        guard_reason TEXT,
        error TEXT,
        actor_id INTEGER REFERENCES users(id) ON DELETE SET NULL
      );
      CREATE INDEX IF NOT EXISTS idx_directory_runs_dir ON directory_runs(directory_id, id);`,
  },
  {
    version: 111,
    name: 'route_acl_people',
    // Device ACL and persons/groups (docs/groups.md "Zugriff per Gruppe",
    // services/groupAccess.js): routes.acl_people = 1 lets the Caddy peer ACL
    // of an acl_enabled route also pass the devices of the route's persons
    // (user_ids) and of the effective members of its groups; 0 = only the
    // listed devices (route_peer_acl) pass, persons and groups only control
    // visibility — the behaviour before person groups. Existing routes with
    // the ACL on AND at least one person keep that behaviour (acl_people = 0,
    // otherwise the update would silently widen their access); everything
    // else — routes without the ACL, ACL routes without persons, new routes —
    // gets 1. user_ids is parsed in JS like groupAccess.parseIdList (NULL, '',
    // '[]' and malformed JSON hold no id) by `run`, which the migration
    // runner executes after `sql` in the same transaction.
    sql: `ALTER TABLE routes ADD COLUMN acl_people INTEGER NOT NULL DEFAULT 1;`,
    run: (db) => {
      const { legacyAclPeople } = require('../services/groupAccess');
      const off = db.prepare('UPDATE routes SET acl_people = 0 WHERE id = ?');
      for (const r of db.prepare('SELECT id, acl_enabled, user_ids FROM routes').all()) {
        if (legacyAclPeople(r) === 0) off.run(r.id);
      }
    },
    detect: (db) => hasColumn(db, 'routes', 'acl_people'),
  },
  {
    version: 112,
    name: 'directory_delta_sync',
    // Incremental directory sync (docs/groups.md "Verzeichnis-Abgleich und
    // Anmeldung" › Schedule, services/directory/sync.js):
    //   directories.full_sync_hours   a full sync at least every N hours
    //                      (1–168, default 24); runs in between only fetch
    //                      the changes (Entra delta query, AD uSNChanged,
    //                      LDAP modifyTimestamp). Only full syncs see
    //                      accounts deleted in AD / LDAP for sure.
    //   directory_runs.mode 'full' | 'delta' (the run history shows it;
    //                      older runs were all full).
    //   directory_sync_state one row per directory: fingerprint (kind,
    //                      settings and selected groups the state belongs
    //                      to — another value forces a full sync),
    //                      cursor_json (the adapter's delta position: Graph
    //                      deltaLinks, the domain controller and its
    //                      highestCommittedUSN, the LDAP modifyTimestamp
    //                      watermark; NULL = this directory cannot do
    //                      delta, every run is full) and snapshot_json (the
    //                      directory data the last applied run used: groups
    //                      with members and the member profiles — a delta
    //                      run applies the changes to it and plans against
    //                      the complete result like a full run).
    //                      Written only after a run was applied; a stopped
    //                      or failed run keeps the old position. Not part of
    //                      the backup: after a restore the first run is full.
    // The reserved directories.cursor of migration 110 stays unused.
    sql: `
      ALTER TABLE directories ADD COLUMN full_sync_hours INTEGER NOT NULL DEFAULT 24;
      ALTER TABLE directory_runs ADD COLUMN mode TEXT NOT NULL DEFAULT 'full';
      CREATE TABLE IF NOT EXISTS directory_sync_state (
        directory_id INTEGER PRIMARY KEY REFERENCES directories(id) ON DELETE CASCADE,
        fingerprint TEXT NOT NULL,
        cursor_json TEXT,
        snapshot_json TEXT NOT NULL DEFAULT '{}',
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      );`,
    detect: (db) => tableExists(db, 'directory_sync_state') && hasColumn(db, 'directories', 'full_sync_hours') && hasColumn(db, 'directory_runs', 'mode'),
  },
  {
    version: 113,
    name: 'directory_self_enroll',
    // "Geräte selbst einrichten erlauben" per directory (docs/groups.md
    // "Anmeldung in den Apps"): directories.self_enroll = 1 lets every
    // enabled account of this directory create setup codes for its own
    // devices (portal "Meine Geräte", sign-in in the apps) without the
    // per-user permission users.self_enroll_enabled. Off by default — the
    // per-user switch keeps working either way (services/users.js mayEnroll).
    sql: `ALTER TABLE directories ADD COLUMN self_enroll INTEGER NOT NULL DEFAULT 0;`,
    detect: (db) => hasColumn(db, 'directories', 'self_enroll'),
  },
  {
    version: 114,
    name: 'storage_targets',
    // Storage targets (docs/storage-targets.md): a folder of this server, a
    // NAS over SMB / WebDAV or an S3 bucket where the plugin media store keeps
    // the files of a plugin's areas (plugin.json media.areas). config_json:
    // where and as whom (never a password); secret_enc: the password / secret
    // key as JSON, encrypted with GC_ENCRYPTION_KEY (utils/crypto, like
    // directories.secret_enc). The last check (write, read, delete a test file,
    // free space) is kept on the row for the admin page.
    sql: `
      CREATE TABLE IF NOT EXISTS storage_targets (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        kind TEXT NOT NULL CHECK (kind IN ('local', 'smb', 'webdav', 's3')),
        label TEXT NOT NULL,
        config_json TEXT NOT NULL DEFAULT '{}',
        secret_enc TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now')),
        checked_at TEXT,
        check_ok INTEGER,
        check_error TEXT,
        free_bytes INTEGER,
        total_bytes INTEGER
      );`,
    detect: (db) => tableExists(db, 'storage_targets'),
  },
  {
    version: 115,
    name: 'plugin_media_areas',
    // Areas of the plugin media store (docs/plugins.md "Media areas",
    // plugin.json media.areas): a plugin's files grouped by area, each area
    // kept on a storage target (target_id; NULL = this server). Moving an area
    // (moving = 1, moving_to) copies its files in the background. Per file:
    // area / path (the plugin's own name for it), target_id + remote_key (where
    // its durable copy is; NULL = the local file), nonce_prefix (header of the
    // sealed file, for range reads straight from the target), local (a local
    // copy exists — the cache of a remote file, or the file itself),
    // accessed_at (the cache's LRU), push_error. plugin_media_gone: objects
    // left on a target that still have to be deleted there.
    sql: `
      CREATE TABLE IF NOT EXISTS plugin_media_areas (
        plugin TEXT NOT NULL,
        area TEXT NOT NULL,
        label TEXT NOT NULL,
        target_id INTEGER,
        moving INTEGER NOT NULL DEFAULT 0,
        moving_to INTEGER,
        quota_bytes INTEGER,
        admin_quota_bytes INTEGER,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now')),
        PRIMARY KEY (plugin, area)
      );
      ALTER TABLE plugin_media ADD COLUMN area TEXT;
      ALTER TABLE plugin_media ADD COLUMN path TEXT;
      ALTER TABLE plugin_media ADD COLUMN target_id INTEGER;
      ALTER TABLE plugin_media ADD COLUMN remote_key TEXT;
      ALTER TABLE plugin_media ADD COLUMN nonce_prefix TEXT;
      ALTER TABLE plugin_media ADD COLUMN local INTEGER NOT NULL DEFAULT 1;
      ALTER TABLE plugin_media ADD COLUMN accessed_at TEXT;
      ALTER TABLE plugin_media ADD COLUMN push_error TEXT;
      CREATE INDEX IF NOT EXISTS idx_plugin_media_area ON plugin_media(plugin, area);
      CREATE TABLE IF NOT EXISTS plugin_media_gone (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        target_id INTEGER NOT NULL,
        remote_key TEXT NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        next_at TEXT NOT NULL DEFAULT (datetime('now')),
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );`,
    detect: (db) => tableExists(db, 'plugin_media_areas') && hasColumn(db, 'plugin_media', 'push_error') && tableExists(db, 'plugin_media_gone'),
  },
  {
    version: 116,
    name: 'plugin_media_files',
    // Readable files on storage targets (docs/plugins.md "Media areas"): an
    // area's form — 'blocks' (sealed, opaque keys) or 'files' (the plugin's
    // paths, plain bytes, e.g. on a NAS) — and its last scan for changes made
    // on the target. Per file: stored_form (form of the remote copy), want_key
    // (where the copy belongs now), version_of / version_at (a version kept
    // with gc.media.version), remote_size / remote_mtime (as the target
    // listed it), missing_since (gone on the target, removed after a second
    // scan). plugin_media_changes: the journal of changes found on targets
    // (gc.media.areas.changes).
    sql: `
      ALTER TABLE plugin_media_areas ADD COLUMN form TEXT NOT NULL DEFAULT 'blocks';
      ALTER TABLE plugin_media_areas ADD COLUMN scanned_at TEXT;
      ALTER TABLE plugin_media_areas ADD COLUMN scan_error TEXT;
      ALTER TABLE plugin_media_areas ADD COLUMN scan_stats TEXT;
      ALTER TABLE plugin_media_areas ADD COLUMN confirm_removals INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE plugin_media ADD COLUMN stored_form TEXT;
      ALTER TABLE plugin_media ADD COLUMN want_key TEXT;
      ALTER TABLE plugin_media ADD COLUMN version_of TEXT;
      ALTER TABLE plugin_media ADD COLUMN version_at TEXT;
      ALTER TABLE plugin_media ADD COLUMN remote_size INTEGER;
      ALTER TABLE plugin_media ADD COLUMN remote_mtime INTEGER;
      ALTER TABLE plugin_media ADD COLUMN missing_since TEXT;
      UPDATE plugin_media SET stored_form = 'blocks' WHERE target_id IS NOT NULL;
      UPDATE plugin_media SET want_key = plugin || '/' || area || '/' || substr(id, 1, 2) || '/' || id WHERE area IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_plugin_media_path ON plugin_media(plugin, area, path);
      CREATE INDEX IF NOT EXISTS idx_plugin_media_remote ON plugin_media(target_id, remote_key);
      CREATE TABLE IF NOT EXISTS plugin_media_changes (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        plugin TEXT NOT NULL,
        area TEXT NOT NULL,
        type TEXT NOT NULL,
        media_id TEXT,
        previous_id TEXT,
        path TEXT,
        at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      CREATE INDEX IF NOT EXISTS idx_plugin_media_changes ON plugin_media_changes(plugin, area, seq);`,
    detect: (db) => hasColumn(db, 'plugin_media', 'missing_since') && tableExists(db, 'plugin_media_changes'),
  },
  {
    version: 117,
    name: 'plugin_public_links_v2',
    // Links v2 (docs/plugins.md "Public links", publicLinks.js, since 1.205.0):
    //   plugin_public_links  kind 'files' (as before) | 'folder' (the current
    //                        content of area / root_path) | 'upload' (people
    //                        put files into area / root_path); mode 'view'
    //                        (no download) | 'download'; no_expiry (an
    //                        administrator allowed links without an end —
    //                        expires_at then far ahead); upload limits and
    //                        counters; opens (page views).
    //   plugin_public_link_events   the log: open, unlock, pin_failed,
    //                        download, zip, upload, locked — IP shortened
    //                        (/24, /48), the visitor's random id.
    //   plugin_public_link_uploads  the files that came in through an
    //                        upload link, with the name the uploader gave.
    sql: `
      ALTER TABLE plugin_public_links ADD COLUMN kind TEXT NOT NULL DEFAULT 'files';
      ALTER TABLE plugin_public_links ADD COLUMN mode TEXT NOT NULL DEFAULT 'download';
      ALTER TABLE plugin_public_links ADD COLUMN area TEXT;
      ALTER TABLE plugin_public_links ADD COLUMN root_path TEXT;
      ALTER TABLE plugin_public_links ADD COLUMN no_expiry INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE plugin_public_links ADD COLUMN upload_max_files INTEGER;
      ALTER TABLE plugin_public_links ADD COLUMN upload_max_bytes INTEGER;
      ALTER TABLE plugin_public_links ADD COLUMN upload_types TEXT;
      ALTER TABLE plugin_public_links ADD COLUMN uploads INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE plugin_public_links ADD COLUMN upload_bytes INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE plugin_public_links ADD COLUMN opens INTEGER NOT NULL DEFAULT 0;
      CREATE TABLE IF NOT EXISTS plugin_public_link_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        token_hash TEXT NOT NULL REFERENCES plugin_public_links(token_hash) ON DELETE CASCADE,
        at TEXT NOT NULL,
        kind TEXT NOT NULL,
        ip TEXT,
        visitor TEXT,
        name TEXT,
        media_id TEXT,
        bytes INTEGER,
        uploader TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_plugin_public_link_events ON plugin_public_link_events(token_hash, id);
      CREATE TABLE IF NOT EXISTS plugin_public_link_uploads (
        token_hash TEXT NOT NULL REFERENCES plugin_public_links(token_hash) ON DELETE CASCADE,
        media_id TEXT NOT NULL,
        name TEXT,
        path TEXT,
        uploader TEXT,
        visitor TEXT,
        bytes INTEGER,
        at TEXT NOT NULL,
        PRIMARY KEY (token_hash, media_id)
      );`,
    detect: (db) => hasColumn(db, 'plugin_public_links', 'opens') && tableExists(db, 'plugin_public_link_uploads'),
  },
  {
    version: 118,
    name: 'cloud_accounts',
    // Cloud accounts (docs/cloud-accounts.md, services/cloudAccounts/):
    //   storage_targets  the kinds 'gdrive' (Google Drive) and 'onedrive' join
    //                    the CHECK — the table is copied over (SQLite cannot
    //                    change a CHECK); the token of such a target lives in
    //                    its secret_enc like a password.
    //   cloud_connections  Google Drive / OneDrive of a person for one plugin
    //                    (gc.cloud, permissions.cloudImport): the token as JSON
    //                    encrypted with GC_ENCRYPTION_KEY, the account's name
    //                    and id; gone with the person (and with the plugin).
    sql: `
      CREATE TABLE storage_targets_v2 (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        kind TEXT NOT NULL CHECK (kind IN ('local', 'smb', 'webdav', 's3', 'gdrive', 'onedrive')),
        label TEXT NOT NULL,
        config_json TEXT NOT NULL DEFAULT '{}',
        secret_enc TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now')),
        checked_at TEXT,
        check_ok INTEGER,
        check_error TEXT,
        free_bytes INTEGER,
        total_bytes INTEGER
      );
      INSERT INTO storage_targets_v2 (id, kind, label, config_json, secret_enc, created_at, updated_at, checked_at, check_ok, check_error, free_bytes, total_bytes)
        SELECT id, kind, label, config_json, secret_enc, created_at, updated_at, checked_at, check_ok, check_error, free_bytes, total_bytes FROM storage_targets;
      DROP TABLE storage_targets;
      ALTER TABLE storage_targets_v2 RENAME TO storage_targets;
      CREATE TABLE IF NOT EXISTS cloud_connections (
        id TEXT PRIMARY KEY,
        provider TEXT NOT NULL CHECK (provider IN ('google', 'microsoft')),
        plugin TEXT NOT NULL,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        account TEXT,
        account_id TEXT,
        token_enc TEXT NOT NULL,
        connected_at TEXT NOT NULL DEFAULT (datetime('now')),
        used_at TEXT,
        error TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_cloud_connections_owner ON cloud_connections(plugin, user_id);`,
    detect: (db) => tableExists(db, 'cloud_connections'),
  },
  {
    version: 119,
    name: 'ai_service',
    // The AI service gc.ai (docs/plugins.md "AI requests", services/ai/):
    //   ai_providers      one row per provider ('openai' | 'anthropic' |
    //                     'gemini' | 'openrouter'): the API key encrypted
    //                     with the server key (utils/crypto, never read
    //                     back), its last four characters, the chosen
    //                     models, the capabilities found by the last test,
    //                     model_info: what the model list said of the chosen
    //                     model (OpenRouter: structured outputs, price).
    //   ai_plugin_policy  per plugin with permissions.ai: allowed (1 after
    //                     the administrator agreed in the install dialog),
    //                     provider (NULL = the default one).
    //   ai_requests       the log, metadata only (no input, no answer),
    //                     kept 90 days; cost in millionths of a cent (EUR),
    //                     estimated = 1 when no price was known.
    sql: `
      CREATE TABLE IF NOT EXISTS ai_providers (
        id            TEXT PRIMARY KEY,
        enabled       INTEGER NOT NULL DEFAULT 0,
        key_encrypted TEXT,
        key_hint      TEXT,
        model_text    TEXT,
        model_audio   TEXT,
        capabilities  TEXT,
        model_info    TEXT,
        checked_at    INTEGER,
        check_error   TEXT
      );
      CREATE TABLE IF NOT EXISTS ai_plugin_policy (
        plugin_id     TEXT PRIMARY KEY,
        allowed       INTEGER NOT NULL DEFAULT 0,
        provider      TEXT
      );
      CREATE TABLE IF NOT EXISTS ai_requests (
        id              INTEGER PRIMARY KEY AUTOINCREMENT,
        at              INTEGER NOT NULL,
        plugin_id       TEXT NOT NULL,
        user_id         INTEGER,
        task            TEXT,
        provider        TEXT,
        model           TEXT,
        kind            TEXT NOT NULL,
        input_tokens    INTEGER NOT NULL DEFAULT 0,
        output_tokens   INTEGER NOT NULL DEFAULT 0,
        audio_seconds   INTEGER NOT NULL DEFAULT 0,
        media_count     INTEGER NOT NULL DEFAULT 0,
        cost_microcents INTEGER NOT NULL DEFAULT 0,
        duration_ms     INTEGER NOT NULL DEFAULT 0,
        outcome         TEXT NOT NULL,
        fallback        INTEGER NOT NULL DEFAULT 0,
        estimated       INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS idx_ai_requests_at ON ai_requests(at);
      CREATE INDEX IF NOT EXISTS idx_ai_requests_plugin ON ai_requests(plugin_id, at);`,
    detect: (db) => tableExists(db, 'ai_providers') && tableExists(db, 'ai_plugin_policy') && tableExists(db, 'ai_requests'),
  },
  {
    version: 120,
    name: 'plugin_public_link_file_paths',
    // Public links of kind 'files' for a free choice of files and folders
    // (docs/plugins.md "Public links", publicLinks.js, since 1.215.0): up to
    // 5000 files, each with the sub folder it lies in on the page and in the
    // ZIP (relative, normalised; NULL = the top — every link before).
    sql: 'ALTER TABLE plugin_public_link_files ADD COLUMN path TEXT;',
    detect: (db) => hasColumn(db, 'plugin_public_link_files', 'path'),
  },
  {
    version: 121,
    name: 'log_problems_saved_views',
    // Logs & Monitoring (FEATURES.md "Logs & Monitoring"): the state of a
    // problem (same errors grouped, services/logProblems.js) — open, watch,
    // resolved, muted until — and the saved filters / export templates.
    sql: `
      CREATE TABLE IF NOT EXISTS log_problems (
        key              TEXT PRIMARY KEY,
        status           TEXT NOT NULL DEFAULT 'open',
        muted_until      INTEGER,
        resolved_at      INTEGER,
        notify_on_return INTEGER NOT NULL DEFAULT 0,
        notified_at      INTEGER,
        title            TEXT,
        updated_at       INTEGER NOT NULL,
        updated_by       INTEGER
      );
      CREATE TABLE IF NOT EXISTS log_saved_views (
        id         INTEGER PRIMARY KEY AUTOINCREMENT,
        kind       TEXT NOT NULL,
        name       TEXT NOT NULL,
        data       TEXT NOT NULL,
        created_by INTEGER,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_log_saved_views_kind ON log_saved_views(kind, name);`,
    detect: (db) => tableExists(db, 'log_problems') && tableExists(db, 'log_saved_views'),
  },
  {
    version: 122,
    name: 'plugin_logs_version',
    // Logs & Monitoring (services/logEvents.js): the plugin version an entry
    // of the plugin's log was written with — list, detail, problems and
    // export show it instead of the version installed now. NULL = written
    // before (no version shown).
    sql: 'ALTER TABLE plugin_logs ADD COLUMN plugin_version TEXT;',
    detect: (db) => hasColumn(db, 'plugin_logs', 'plugin_version'),
  },
  {
    version: 123,
    name: 'ip_block_route_guard',
    // Einstellungen › Sicherheit (services/ipBlock.js, routeGuard.js,
    // vpnGuard.js): the IP block over every entry point — bans with their
    // level (1st/2nd/3rd, 0 = by hand), the failures counted per address, the
    // number of bans per address (the next one lasts longer); the routes an
    // admin marked "Ist Absicht"; the endpoints and countries a VPN peer has
    // connected from.
    sql: `
      CREATE TABLE IF NOT EXISTS ip_blocks (
        ip          TEXT PRIMARY KEY,
        manual      INTEGER NOT NULL DEFAULT 0,
        level       INTEGER NOT NULL DEFAULT 1,
        reason      TEXT NOT NULL,
        detail      TEXT,
        hits        INTEGER,
        created_at  INTEGER NOT NULL,
        expires_at  INTEGER,
        created_by  INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_ip_blocks_expires ON ip_blocks(expires_at);
      CREATE TABLE IF NOT EXISTS ip_block_failures (
        id      INTEGER PRIMARY KEY AUTOINCREMENT,
        ip      TEXT NOT NULL,
        source  TEXT NOT NULL,
        detail  TEXT,
        at      INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_ip_block_failures_ip ON ip_block_failures(ip, at);
      CREATE INDEX IF NOT EXISTS idx_ip_block_failures_at ON ip_block_failures(at);
      CREATE TABLE IF NOT EXISTS ip_block_strikes (
        ip           TEXT PRIMARY KEY,
        strikes      INTEGER NOT NULL DEFAULT 0,
        last_ban_at  INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS route_guard_acks (
        route_id  INTEGER PRIMARY KEY,
        kind      TEXT NOT NULL,
        at        INTEGER NOT NULL,
        by_user   INTEGER,
        FOREIGN KEY (route_id) REFERENCES routes(id) ON DELETE CASCADE
      );
      CREATE TABLE IF NOT EXISTS peer_endpoints_seen (
        peer_id     INTEGER NOT NULL,
        ip          TEXT NOT NULL,
        country     TEXT,
        first_seen  INTEGER NOT NULL,
        last_seen   INTEGER NOT NULL,
        PRIMARY KEY (peer_id, ip),
        FOREIGN KEY (peer_id) REFERENCES peers(id) ON DELETE CASCADE
      );`,
    detect: (db) => tableExists(db, 'ip_blocks') && tableExists(db, 'ip_block_failures') && tableExists(db, 'ip_block_strikes')
      && tableExists(db, 'route_guard_acks') && tableExists(db, 'peer_endpoints_seen'),
  },
  {
    version: 124,
    name: 'malware_scan',
    // Einstellungen › Sicherheit › Virenscan (services/scan/): the state of
    // every plugin file (NULL = from before, "unchecked"), whether it may be
    // served, what was found and by whom; the findings with their history
    // (quarantine 30 days, released, deleted, not scannable), the checksums
    // released by an administrator and the local list of known malware
    // (SHA-256, MalwareBazaar).
    sql: `
      ALTER TABLE plugin_media ADD COLUMN scan_state TEXT;
      ALTER TABLE plugin_media ADD COLUMN scan_blocked INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE plugin_media ADD COLUMN scan_source TEXT;
      ALTER TABLE plugin_media ADD COLUMN scan_at INTEGER;
      ALTER TABLE plugin_media ADD COLUMN scan_finding TEXT;
      ALTER TABLE plugin_media ADD COLUMN scan_engine TEXT;
      CREATE INDEX IF NOT EXISTS idx_plugin_media_scan ON plugin_media(scan_state);
      CREATE TABLE IF NOT EXISTS scan_findings (
        id             INTEGER PRIMARY KEY AUTOINCREMENT,
        media_id       TEXT,
        plugin         TEXT,
        source         TEXT,
        name           TEXT,
        mime           TEXT,
        bytes          INTEGER,
        sha256         TEXT,
        owner_user_id  INTEGER,
        sender         TEXT,
        finding        TEXT,
        engine         TEXT,
        detail         TEXT,
        state          TEXT NOT NULL,
        created_at     INTEGER NOT NULL,
        expires_at     INTEGER,
        resolved_at    INTEGER,
        resolved_by    INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_scan_findings_state ON scan_findings(state, created_at);
      CREATE INDEX IF NOT EXISTS idx_scan_findings_media ON scan_findings(media_id);
      CREATE TABLE IF NOT EXISTS scan_exceptions (
        sha256      TEXT PRIMARY KEY,
        finding     TEXT,
        name        TEXT,
        created_at  INTEGER NOT NULL,
        created_by  INTEGER
      );
      CREATE TABLE IF NOT EXISTS scan_hashes (
        sha256      TEXT PRIMARY KEY,
        signature   TEXT,
        first_seen  INTEGER NOT NULL
      ) WITHOUT ROWID;`,
    detect: (db) => hasColumn(db, 'plugin_media', 'scan_state') && tableExists(db, 'scan_findings')
      && tableExists(db, 'scan_exceptions') && tableExists(db, 'scan_hashes'),
  },
  {
    version: 125,
    name: 'notify_email_subscriptions',
    // E-mail channel of plugin topics (services/notify/personMail.js,
    // docs/plugins.md "Notifications by e-mail"): one person's choice per
    // topic whether its pushes also come by e-mail to the account address.
    // No row = the topic's default (plugin.json notifyTopics[].email). Goes
    // with the account; rows of a removed plugin stay harmless.
    sql: `
      CREATE TABLE IF NOT EXISTS notify_email_subscriptions (
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        topic TEXT NOT NULL,
        enabled INTEGER NOT NULL,
        PRIMARY KEY (user_id, topic)
      );`,
    detect: (db) => tableExists(db, 'notify_email_subscriptions'),
  },
  {
    version: 126,
    name: 'gateway_meta_platform',
    // Gateway assistant (docs/feature-gateway-wizard.md): where a gateway
    // runs — 'rpi' | 'synology' | 'proxmox' | 'linux', NULL for gateways
    // created before the assistant — so "Einrichtung fortsetzen" opens the
    // right instructions; first_seen_at = epoch ms of the first heartbeat
    // ("wartet auf ersten Start" until then, "Erster Kontakt" in the live
    // status). Gateways that already reported keep their last heartbeat as
    // the first one.
    sql: `
      ALTER TABLE gateway_meta ADD COLUMN platform TEXT;
      ALTER TABLE gateway_meta ADD COLUMN first_seen_at INTEGER;
      UPDATE gateway_meta SET first_seen_at = last_seen_at WHERE first_seen_at IS NULL AND last_seen_at IS NOT NULL;`,
    detect: (db) => hasColumn(db, 'gateway_meta', 'platform') && hasColumn(db, 'gateway_meta', 'first_seen_at'),
  },
  {
    version: 127,
    name: 'gateway_edge',
    // Edge parts of plugins on home gateways + the local MQTT broker
    // (services/edge/, docs/plugins.md "Edge part"):
    //   gateway_edge     per gateway: the switches (edge, MQTT, MQTT TLS, unsigned
    //                    edge parts), the last hello and MQTT status of the gateway
    //   edge_assignments plugin × gateway: switched on (enabled), the capabilities an
    //                    administrator approved (snapshot: caps_list, caps_version),
    //                    the last status the gateway reported for it
    //   edge_logs        ring buffer of log lines / events / system notes per
    //                    gateway × plugin (services/edge/store.js keeps the newest N)
    //   mqtt_accounts    device accounts of the gateway's broker: only the
    //                    mosquitto hash ($7$, PBKDF2-SHA512) is kept, never the password
    sql: `
      CREATE TABLE IF NOT EXISTS gateway_edge (
        peer_id             INTEGER PRIMARY KEY REFERENCES peers(id) ON DELETE CASCADE,
        edge_enabled        INTEGER NOT NULL DEFAULT 0,
        mqtt_enabled        INTEGER NOT NULL DEFAULT 0,
        mqtt_tls            INTEGER NOT NULL DEFAULT 0,
        allow_unsigned_edge INTEGER NOT NULL DEFAULT 0,
        hello               TEXT,
        hello_at            INTEGER,
        mqtt_status         TEXT,
        status_at           INTEGER,
        updated_at          INTEGER
      );
      CREATE TABLE IF NOT EXISTS edge_assignments (
        plugin_id     TEXT NOT NULL,
        peer_id       INTEGER NOT NULL REFERENCES peers(id) ON DELETE CASCADE,
        enabled       INTEGER NOT NULL DEFAULT 0,
        caps          TEXT,
        caps_list     TEXT,
        caps_version  TEXT,
        approved_at   INTEGER,
        approved_by   TEXT,
        status        TEXT,
        status_at     INTEGER,
        created_at    INTEGER NOT NULL,
        PRIMARY KEY (plugin_id, peer_id)
      );
      CREATE INDEX IF NOT EXISTS idx_edge_assignments_peer ON edge_assignments(peer_id);
      CREATE TABLE IF NOT EXISTS edge_logs (
        id          INTEGER PRIMARY KEY AUTOINCREMENT,
        peer_id     INTEGER NOT NULL REFERENCES peers(id) ON DELETE CASCADE,
        plugin_id   TEXT,
        kind        TEXT NOT NULL,
        level       TEXT NOT NULL,
        message     TEXT NOT NULL,
        created_at  INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_edge_logs_peer_plugin ON edge_logs(peer_id, plugin_id, id);
      CREATE TABLE IF NOT EXISTS mqtt_accounts (
        id            INTEGER PRIMARY KEY AUTOINCREMENT,
        peer_id       INTEGER NOT NULL REFERENCES peers(id) ON DELETE CASCADE,
        username      TEXT NOT NULL,
        hash          TEXT NOT NULL,
        label         TEXT,
        acl           TEXT NOT NULL,
        plugin_id     TEXT,
        locked        INTEGER NOT NULL DEFAULT 0,
        created_at    INTEGER NOT NULL,
        created_by    TEXT,
        UNIQUE (peer_id, username)
      );`,
    detect: (db) => tableExists(db, 'gateway_edge') && tableExists(db, 'edge_assignments') && tableExists(db, 'edge_logs') && tableExists(db, 'mqtt_accounts'),
  },
  {
    version: 128,
    name: 'gateway_netwatch_inetq',
    // Phase 3a of the gateways (services/gatewayFeatures.js, netwatch.js,
    // inetq.js, homePresence.js):
    //   gateway_features   per gateway: the feature switches sent in the config
    //                      pull (JSON, normalised on read) + notification switches,
    //                      the last UPS status (for the on-battery notice)
    //   netwatch_devices   gateway × MAC: what the network watch saw (address,
    //                      vendor, name in the network, ports) and what an
    //                      administrator made of it (name, owner, status
    //                      new|known|watch, counts for presence)
    //   inetq_samples      5-minute values of the internet quality (30 days)
    //   inetq_hourly       hourly averages after 30 days (1 year)
    //   inetq_outages      outages with cause (1 year)
    //   inetq_speedtests   speed measurements (1 year)
    //   presence_consent   people who switched on "my phone in the Wi-Fi"
    //                      themselves (through a plugin, gc.homeNetwork)
    //   presence_state     home / away of such a person (source wifi)
    sql: `
      CREATE TABLE IF NOT EXISTS gateway_features (
        peer_id        INTEGER PRIMARY KEY REFERENCES peers(id) ON DELETE CASCADE,
        settings       TEXT NOT NULL DEFAULT '{}',
        ups_status     TEXT,
        ups_status_at  INTEGER,
        netwatch_scan_at  INTEGER,
        netwatch_full_at  INTEGER,
        inetq_report_at   INTEGER,
        updated_at     INTEGER
      );
      CREATE TABLE IF NOT EXISTS netwatch_devices (
        id             INTEGER PRIMARY KEY AUTOINCREMENT,
        peer_id        INTEGER NOT NULL REFERENCES peers(id) ON DELETE CASCADE,
        mac            TEXT NOT NULL,
        ip             TEXT,
        vendor         TEXT,
        hostname       TEXT,
        random_mac     INTEGER NOT NULL DEFAULT 0,
        online         INTEGER NOT NULL DEFAULT 0,
        first_seen     INTEGER NOT NULL,
        last_seen      INTEGER NOT NULL,
        ports          TEXT,
        ports_at       INTEGER,
        name           TEXT,
        owner_user_id  INTEGER REFERENCES users(id) ON DELETE SET NULL,
        status         TEXT NOT NULL DEFAULT 'new',
        presence       INTEGER NOT NULL DEFAULT 0,
        presence_online INTEGER,
        presence_at    INTEGER,
        notified_at    INTEGER,
        created_at     INTEGER NOT NULL,
        updated_at     INTEGER,
        UNIQUE (peer_id, mac)
      );
      CREATE INDEX IF NOT EXISTS idx_netwatch_devices_owner ON netwatch_devices(owner_user_id);
      CREATE TABLE IF NOT EXISTS inetq_samples (
        peer_id        INTEGER NOT NULL REFERENCES peers(id) ON DELETE CASCADE,
        t              INTEGER NOT NULL,
        rtt_router_ms  REAL,
        rtt_inet_ms    REAL,
        loss_inet_pct  REAL,
        rtt_server_ms  REAL,
        PRIMARY KEY (peer_id, t)
      );
      CREATE TABLE IF NOT EXISTS inetq_hourly (
        peer_id        INTEGER NOT NULL REFERENCES peers(id) ON DELETE CASCADE,
        t              INTEGER NOT NULL,
        rtt_router_ms  REAL,
        rtt_inet_ms    REAL,
        rtt_inet_max   REAL,
        loss_inet_pct  REAL,
        rtt_server_ms  REAL,
        n              INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (peer_id, t)
      );
      CREATE TABLE IF NOT EXISTS inetq_outages (
        id             INTEGER PRIMARY KEY AUTOINCREMENT,
        peer_id        INTEGER NOT NULL REFERENCES peers(id) ON DELETE CASCADE,
        start_at       INTEGER NOT NULL,
        end_at         INTEGER,
        cause          TEXT NOT NULL DEFAULT 'unknown',
        notified       INTEGER NOT NULL DEFAULT 0,
        UNIQUE (peer_id, start_at)
      );
      CREATE TABLE IF NOT EXISTS inetq_speedtests (
        id             INTEGER PRIMARY KEY AUTOINCREMENT,
        peer_id        INTEGER NOT NULL REFERENCES peers(id) ON DELETE CASCADE,
        at             INTEGER NOT NULL,
        down_mbps      REAL,
        up_mbps        REAL,
        bytes          INTEGER,
        UNIQUE (peer_id, at)
      );
      CREATE TABLE IF NOT EXISTS presence_consent (
        user_id        INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
        enabled        INTEGER NOT NULL DEFAULT 0,
        plugin_id      TEXT,
        updated_at     INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS presence_state (
        user_id        INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
        home           INTEGER NOT NULL,
        since          INTEGER NOT NULL,
        updated_at     INTEGER NOT NULL
      );`,
    detect: (db) => ['gateway_features', 'netwatch_devices', 'inetq_samples', 'inetq_hourly', 'inetq_outages', 'inetq_speedtests', 'presence_consent', 'presence_state']
      .every((t) => tableExists(db, t)),
  },
  {
    version: 129,
    name: 'gateway_dns_cache',
    // Phase 3b of the gateways (services/homeDns.js, homeInternet.js,
    // homeCache.js):
    //   gateway_dns          per gateway: the DNS filter (profiles, lists,
    //                        exceptions, forwarding — JSON, normalised on read)
    //                        and the state of the "filter down" notice
    //   dns_reports          periods a gateway already reported (idempotence, 2 days)
    //   dns_stats_day        daily values per gateway (server time zone, 1 year):
    //                        queries, blocked, cached, response time, the devices
    //                        that asked, the most blocked domains, per profile
    //   home_internet        per person: "Internet aus bis" / "Zeiten ausgesetzt
    //                        bis" set by a plugin (gc.homeNetwork.internet)
    //   gateway_cache        per gateway: the home cache (path, size, kinds),
    //                        its secret (encrypted), the last report
    //   home_cache_blobs     what the server offers to the caches: app updates
    //                        (files kept by the server) and plugin media
    //                        (gc.homeCache.offer), content-addressed (sha256)
    //   home_cache_have      which blobs a gateway holds (its reports)
    //   cache_stats_day      daily counters of a cache (hits, misses, bytes)
    sql: `
      CREATE TABLE IF NOT EXISTS gateway_dns (
        peer_id        INTEGER PRIMARY KEY REFERENCES peers(id) ON DELETE CASCADE,
        settings       TEXT NOT NULL DEFAULT '{}',
        down_since     INTEGER,
        down_reason    TEXT,
        down_notified  INTEGER NOT NULL DEFAULT 0,
        report_at      INTEGER,
        updated_at     INTEGER
      );
      CREATE TABLE IF NOT EXISTS dns_reports (
        peer_id        INTEGER NOT NULL REFERENCES peers(id) ON DELETE CASCADE,
        from_at        INTEGER NOT NULL,
        at             INTEGER NOT NULL,
        PRIMARY KEY (peer_id, from_at)
      );
      CREATE TABLE IF NOT EXISTS dns_stats_day (
        peer_id        INTEGER NOT NULL REFERENCES peers(id) ON DELETE CASCADE,
        day            TEXT NOT NULL,
        queries        INTEGER NOT NULL DEFAULT 0,
        blocked        INTEGER NOT NULL DEFAULT 0,
        cached         INTEGER NOT NULL DEFAULT 0,
        ms_sum         REAL NOT NULL DEFAULT 0,
        ms_n           INTEGER NOT NULL DEFAULT 0,
        clients        TEXT,
        top            TEXT,
        by_profile     TEXT,
        updated_at     INTEGER,
        PRIMARY KEY (peer_id, day)
      );
      CREATE TABLE IF NOT EXISTS home_internet (
        user_id        INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        kind           TEXT NOT NULL,
        until_at       INTEGER NOT NULL,
        actor_user_id  INTEGER,
        plugin_id      TEXT,
        created_at     INTEGER NOT NULL,
        PRIMARY KEY (user_id, kind)
      );
      CREATE TABLE IF NOT EXISTS gateway_cache (
        peer_id        INTEGER PRIMARY KEY REFERENCES peers(id) ON DELETE CASCADE,
        settings       TEXT NOT NULL DEFAULT '{}',
        secret_enc     TEXT,
        used_bytes     INTEGER,
        report_at      INTEGER,
        updated_at     INTEGER
      );
      CREATE TABLE IF NOT EXISTS home_cache_blobs (
        sha256         TEXT PRIMARY KEY,
        size           INTEGER NOT NULL,
        kind           TEXT NOT NULL,
        source         TEXT NOT NULL,
        ref            TEXT,
        plugin_id      TEXT,
        media_id       TEXT,
        file           TEXT,
        user_ids       TEXT,
        priority       INTEGER NOT NULL DEFAULT 50,
        label          TEXT,
        created_at     INTEGER NOT NULL,
        updated_at     INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_home_cache_blobs_source ON home_cache_blobs(source, ref);
      CREATE TABLE IF NOT EXISTS home_cache_have (
        peer_id        INTEGER NOT NULL REFERENCES peers(id) ON DELETE CASCADE,
        sha256         TEXT NOT NULL,
        at             INTEGER NOT NULL,
        PRIMARY KEY (peer_id, sha256)
      );
      CREATE TABLE IF NOT EXISTS cache_stats_day (
        peer_id        INTEGER NOT NULL REFERENCES peers(id) ON DELETE CASCADE,
        day            TEXT NOT NULL,
        hits           INTEGER NOT NULL DEFAULT 0,
        misses         INTEGER NOT NULL DEFAULT 0,
        bytes_served   INTEGER NOT NULL DEFAULT 0,
        bytes_fetched  INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (peer_id, day)
      );`,
    detect: (db) => ['gateway_dns', 'dns_reports', 'dns_stats_day', 'home_internet', 'gateway_cache', 'home_cache_blobs', 'home_cache_have', 'cache_stats_day']
      .every((t) => tableExists(db, t)),
  },
  {
    version: 130,
    name: 'netwatch_decided_at',
    // Gateways in one home network (failover pool, or the same LAN and
    // router — services/homeNetwork.js gatewayHomes()) share what an
    // administrator decided about a device (services/netwatch.js):
    //   netwatch_devices.decided_at  when name / owner / status / presence
    //                      were last set by an administrator (or by the
    //                      person through setCounts). updated_at changes
    //                      with every report of the gateway and cannot say
    //                      that. Merging the rows of one MAC, the row
    //                      decided last wins.
    //   idx_netwatch_devices_mac     the rows of one MAC on every gateway.
    // Backfill: the time of the last "netwatch_device_changed" activity of
    // the device (the activity log keeps it with details.device_id); rows
    // without one stay NULL (never decided, or the entry is gone). The merge
    // of rows that are already doubled runs at the start of the server
    // (netwatch.reconcileHomes(), gatewayOps) — which gateways form one home
    // network depends on their reports, not on this migration.
    sql: `
      ALTER TABLE netwatch_devices ADD COLUMN decided_at INTEGER;
      CREATE INDEX IF NOT EXISTS idx_netwatch_devices_mac ON netwatch_devices(mac);`,
    run: (db) => {
      const set = db.prepare('UPDATE netwatch_devices SET decided_at = ? WHERE id = ?');
      const rows = db.prepare(`SELECT CAST(json_extract(details, '$.device_id') AS INTEGER) AS id, MAX(created_at) AS at FROM activity_log
        WHERE event_type = 'netwatch_device_changed' AND json_valid(details) GROUP BY 1`).all();
      for (const r of rows) {
        const at = Date.parse(String(r.at || '').replace(' ', 'T') + 'Z');
        if (Number.isSafeInteger(r.id) && Number.isFinite(at)) set.run(at, r.id);
      }
    },
    detect: (db) => hasColumn(db, 'netwatch_devices', 'decided_at'),
  },
  {
    version: 131,
    name: 'gateway_pool_events',
    // Switches of a gateway pool (services/gatewayPoolState.js
    // recordSwitches()): one row whenever the member that serves the pool's
    // routes changes — the reserve takes over ('failover'), the first gateway
    // is back after the failback cooldown ('failback'), no member is left
    // ('outage') or one is back ('restored'), an administrator changed the
    // members or the mode ('change'). 'initial' is the baseline the first
    // record of a pool starts from; the page "Letzte Wechsel" leaves it out.
    //   to_peer_id    the member serving afterwards (NULL: none; for load
    //                 balancing the first of the serving members)
    //   from_peer_id  the member serving before (NULL: none / unknown)
    //   at            epoch ms
    // At most 50 rows per pool are kept (the oldest go first). No foreign
    // key on the peers: the history keeps a removed gateway's switches.
    sql: `
      CREATE TABLE IF NOT EXISTS gateway_pool_events (
        id            INTEGER PRIMARY KEY AUTOINCREMENT,
        pool_id       INTEGER NOT NULL REFERENCES gateway_pools(id) ON DELETE CASCADE,
        at            INTEGER NOT NULL,
        kind          TEXT NOT NULL,
        from_peer_id  INTEGER,
        to_peer_id    INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_gateway_pool_events_pool ON gateway_pool_events(pool_id, id);`,
    detect: (db) => tableExists(db, 'gateway_pool_events'),
  },
  {
    version: 132,
    name: 'print',
    // Drucken & Scannen (phase 3c, step 1 — services/homePrint.js, the
    // contract "Phase 3c"): printers and scanners the gateways find in their
    // home network, the print queue (24 h) and the scans.
    //   print_devices  the last report of a gateway (POST /api/v1/gateway/print/devices):
    //                  one row per device it knows, `data` the checked view
    //                  (name, model, address, printer/scanner parts, ink)
    //   print_jobs     a job of a plugin for a person: the file lies in
    //                  <data>/print-jobs/<id>.bin until the gateway gave it to
    //                  the printer (or it ended, expired after 24 h); state
    //                  queued → sending → printing → done | failed, waiting
    //                  while the printer is off, canceled, expired
    //   print_scans    a scan of a plugin for a person; `pages` the JSON list
    //                  of the pages (media of the plugin, unclaimed, a small
    //                  preview as base64)
    sql: `
      CREATE TABLE IF NOT EXISTS print_devices (
        peer_id      INTEGER NOT NULL REFERENCES peers(id) ON DELETE CASCADE,
        device_id    TEXT NOT NULL,
        data         TEXT NOT NULL,
        online       INTEGER NOT NULL DEFAULT 0,
        seen_at      INTEGER,
        reported_at  INTEGER NOT NULL,
        PRIMARY KEY (peer_id, device_id)
      );
      CREATE TABLE IF NOT EXISTS print_jobs (
        id           TEXT PRIMARY KEY,
        plugin_id    TEXT NOT NULL,
        user_id      INTEGER NOT NULL,
        peer_id      INTEGER NOT NULL REFERENCES peers(id) ON DELETE CASCADE,
        device_id    TEXT NOT NULL,
        name         TEXT NOT NULL,
        format       TEXT NOT NULL,
        size         INTEGER NOT NULL,
        sha256       TEXT NOT NULL,
        pages        INTEGER NOT NULL DEFAULT 1,
        copies       INTEGER NOT NULL DEFAULT 1,
        color        INTEGER NOT NULL DEFAULT 0,
        duplex       INTEGER NOT NULL DEFAULT 0,
        state        TEXT NOT NULL,
        error        TEXT,
        message      TEXT,
        ipp_job_id   INTEGER,
        created_at   INTEGER NOT NULL,
        updated_at   INTEGER NOT NULL,
        expires_at   INTEGER NOT NULL,
        done_at      INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_print_jobs_peer ON print_jobs(peer_id, state);
      CREATE INDEX IF NOT EXISTS idx_print_jobs_plugin ON print_jobs(plugin_id, updated_at);
      CREATE TABLE IF NOT EXISTS print_scans (
        id           TEXT PRIMARY KEY,
        plugin_id    TEXT NOT NULL,
        user_id      INTEGER NOT NULL,
        peer_id      INTEGER NOT NULL REFERENCES peers(id) ON DELETE CASCADE,
        device_id    TEXT NOT NULL,
        settings     TEXT NOT NULL,
        state        TEXT NOT NULL,
        pages        TEXT NOT NULL DEFAULT '[]',
        error        TEXT,
        created_at   INTEGER NOT NULL,
        updated_at   INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_print_scans_plugin ON print_scans(plugin_id, updated_at);`,
    detect: (db) => ['print_devices', 'print_jobs', 'print_scans'].every((t) => tableExists(db, t)),
  },
  {
    version: 133,
    name: 'radio',
    // Funk (phase 3c, step 2 — services/homeRadio.js): the Bluetooth sensors a
    // gateway hears (POST /api/v1/gateway/radio/ble), one row per gateway and
    // address. `accepted` = taken over by the administrator ("Übernehmen", only
    // those reach plugins through gc.radio), `label` the name given here,
    // `adv_name` the one the sensor sends, `data` the last values (JSON).
    // Not taken over and not heard for a day → gone (homeRadio.housekeeping).
    sql: `
      CREATE TABLE IF NOT EXISTS gateway_ble_sensors (
        peer_id      INTEGER NOT NULL REFERENCES peers(id) ON DELETE CASCADE,
        mac          TEXT NOT NULL,
        format       TEXT NOT NULL,
        encrypted    INTEGER NOT NULL DEFAULT 0,
        accepted     INTEGER NOT NULL DEFAULT 0,
        label        TEXT,
        adv_name     TEXT,
        data         TEXT NOT NULL DEFAULT '{}',
        rssi         INTEGER,
        first_seen   INTEGER,
        seen_at      INTEGER,
        reported_at  INTEGER NOT NULL,
        PRIMARY KEY (peer_id, mac)
      );
      CREATE INDEX IF NOT EXISTS idx_gateway_ble_sensors_accepted ON gateway_ble_sensors(accepted, peer_id);`,
    detect: (db) => tableExists(db, 'gateway_ble_sensors'),
  },
  {
    version: 134,
    name: 'ai_requests_route',
    // Lokale KI (phase 3c, step 3 — services/ai/local.js): why a request went
    // where it went — 'local' (mode "Für alles"), 'private' (Drive/Mail in the
    // mode "Nur für private Inhalte"), 'budget' (the cloud budget was used up),
    // 'local_only' (no cloud provider), 'cloud', 'fixed' (the plugin's own
    // provider), 'test' (the test button). NULL for every row before.
    sql: 'ALTER TABLE ai_requests ADD COLUMN route TEXT;',
    detect: (db) => hasColumn(db, 'ai_requests', 'route'),
  },
  {
    version: 135,
    name: 'gateway_live_state',
    // Live state of a gateway (services/gatewayLiveState.js): the notice a
    // gateway sends right before it stops (POST /api/v1/gateway/going-down,
    // reason 'update' | 'restart') and the down alarms held back while an
    // expected restart (an update GateControl asked for) is under way —
    // gatewayHealth's (down_alarm_held_at) and the legacy sliding window's
    // (offline_alarm_held_at). A held alarm is sent late when the gateway does
    // not come back in time and dropped, together with its "back online"
    // alarm, when it does.
    sql: `
      ALTER TABLE gateway_meta ADD COLUMN going_down_at INTEGER;
      ALTER TABLE gateway_meta ADD COLUMN going_down_reason TEXT;
      ALTER TABLE gateway_meta ADD COLUMN down_alarm_held_at INTEGER;
      ALTER TABLE gateway_meta ADD COLUMN offline_alarm_held_at INTEGER;`,
    detect: (db) => hasColumn(db, 'gateway_meta', 'going_down_at'),
  },
  {
    version: 136,
    name: 'home_cameras',
    // Kameras im Heimnetz (phase 3c, step 4 — services/homeCameras.js, the
    // gateway's docs/cameras.md): the cameras of a gateway (address, ONVIF or
    // RTSP, profile, settings; the camera password encrypted with the server
    // key, never in the config pull — the gateway fetches it from
    // GET /api/v1/gateway/cameras/credentials), the gateways' last reports
    // (state, storage) and the events (person / vehicle / animal / motion) with
    // the data of their clips — the clips themselves stay on the gateway.
    sql: `
      CREATE TABLE IF NOT EXISTS home_cameras (
        id            TEXT PRIMARY KEY,
        peer_id       INTEGER NOT NULL REFERENCES peers(id) ON DELETE CASCADE,
        name          TEXT NOT NULL,
        host          TEXT NOT NULL,
        onvif_port    INTEGER,
        onvif_path    TEXT,
        rtsp_port     INTEGER,
        rtsp_path     TEXT,
        profile       TEXT,
        username      TEXT,
        password_enc  TEXT,
        manufacturer  TEXT,
        model         TEXT,
        firmware      TEXT,
        codec         TEXT,
        kinds         TEXT NOT NULL DEFAULT '[]',
        settings      TEXT NOT NULL DEFAULT '{}',
        state         TEXT,
        plugin_id     TEXT,
        created_at    INTEGER NOT NULL,
        updated_at    INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_home_cameras_peer ON home_cameras(peer_id);
      CREATE TABLE IF NOT EXISTS home_camera_gateways (
        peer_id      INTEGER PRIMARY KEY REFERENCES peers(id) ON DELETE CASCADE,
        report       TEXT NOT NULL DEFAULT '{}',
        reported_at  INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS home_camera_events (
        id           TEXT PRIMARY KEY,
        camera_id    TEXT NOT NULL REFERENCES home_cameras(id) ON DELETE CASCADE,
        peer_id      INTEGER NOT NULL,
        kind         TEXT NOT NULL,
        kinds        TEXT NOT NULL DEFAULT '[]',
        started_at   INTEGER NOT NULL,
        ended_at     INTEGER,
        nobody_home  INTEGER,
        clip_ms      INTEGER,
        clip_bytes   INTEGER,
        has_thumb    INTEGER NOT NULL DEFAULT 0,
        clip_gone    INTEGER NOT NULL DEFAULT 0,
        created_at   INTEGER NOT NULL,
        updated_at   INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_home_camera_events_cam ON home_camera_events(camera_id, started_at);
      CREATE INDEX IF NOT EXISTS idx_home_camera_events_time ON home_camera_events(started_at);`,
    detect: (db) => ['home_cameras', 'home_camera_gateways', 'home_camera_events'].every((t) => tableExists(db, t)),
  },
  {
    version: 137,
    name: 'plugin_notice_acks',
    // Einrichtungshinweise of plugins (plugin.json setupNotices, services/plugins/setupNotices.js):
    // "Erledigt" of an administrator per plugin and notice id — who and when, and the plugin
    // version it was confirmed for. Removed with "Alles löschen" of the plugin.
    sql: `
      CREATE TABLE IF NOT EXISTS plugin_notice_acks (
        plugin_id       TEXT NOT NULL,
        notice_id       TEXT NOT NULL,
        plugin_version  TEXT,
        acked_by        TEXT,
        acked_by_id     INTEGER,
        acked_at        INTEGER NOT NULL,
        PRIMARY KEY (plugin_id, notice_id)
      );`,
    detect: (db) => tableExists(db, 'plugin_notice_acks'),
  },
  {
    version: 138,
    name: 'home_cameras_tls',
    // Kameras im Heimnetz mit HTTPS (services/homeCameras.js, gateway docs/cameras.md § 4):
    // onvif_tls — the camera speaks ONVIF over HTTPS (from the test); tls_insecure — the
    // administrator chose "Zertifikat nicht prüfen" for this camera (self-signed certificate).
    // Both 0 for every camera before: plain HTTP, certificates checked.
    sql: `
      ALTER TABLE home_cameras ADD COLUMN onvif_tls INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE home_cameras ADD COLUMN tls_insecure INTEGER NOT NULL DEFAULT 0;`,
    detect: (db) => hasColumn(db, 'home_cameras', 'tls_insecure'),
  },
  {
    version: 139,
    name: 'gateway_radio_keys_zigbee2mqtt',
    // Funk, follow-ups (services/homeRadio.js, the gateway's docs/radio.md):
    // gateway_ble_sensors.key_enc — the key of an encrypted Bluetooth sensor
    // (BTHome v2 / MiBeacon bindkey, 16 bytes), encrypted with the server key
    // (utils/crypto), never in the config pull or a log; key_state — what the
    // gateway reports for it (ok | no_key | wrong_key | unsupported).
    // gateway_zigbee_devices — the devices of a gateway's zigbee2mqtt (its
    // complete list per report): kind/caps for the Smart Home plugin (gc.radio),
    // the last values (JSON). Not reported for 30 days → gone (housekeeping).
    sql: `
      ALTER TABLE gateway_ble_sensors ADD COLUMN key_enc TEXT;
      ALTER TABLE gateway_ble_sensors ADD COLUMN key_state TEXT;
      CREATE TABLE IF NOT EXISTS gateway_zigbee_devices (
        peer_id      INTEGER NOT NULL REFERENCES peers(id) ON DELETE CASCADE,
        ieee         TEXT NOT NULL,
        name         TEXT,
        model        TEXT,
        vendor       TEXT,
        description  TEXT,
        kind         TEXT NOT NULL,
        caps         TEXT NOT NULL DEFAULT '{}',
        data         TEXT NOT NULL DEFAULT '{}',
        dev_type     TEXT,
        power        TEXT,
        supported    INTEGER NOT NULL DEFAULT 1,
        interview    TEXT,
        available    INTEGER,
        seen_at      INTEGER,
        reported_at  INTEGER NOT NULL,
        PRIMARY KEY (peer_id, ieee)
      );`,
    detect: (db) => hasColumn(db, 'gateway_ble_sensors', 'key_enc') && tableExists(db, 'gateway_zigbee_devices'),
  },
  {
    version: 140,
    name: 'print_ocr_media',
    // Drucken & Scannen, Restpunkte phase 3c (services/homePrint.js, gateway docs/print.md):
    //   print_jobs.media / .source  the paper (PWG name, e.g. iso_a4_210x297mm) and the tray
    //                  (media-source keyword) a person chose — null: the printer's own default
    //   print_ocr      a text recognition of a plugin for a person (gc.print.ocr): `pages` the JSON
    //                  list of the page media, done on one gateway with "Texterkennung" on; the result
    //                  is a searchable PDF (media of the plugin, unclaimed) and its text (≤ 1 MB)
    sql: `
      ALTER TABLE print_jobs ADD COLUMN media TEXT;
      ALTER TABLE print_jobs ADD COLUMN source TEXT;
      CREATE TABLE IF NOT EXISTS print_ocr (
        id           TEXT PRIMARY KEY,
        plugin_id    TEXT NOT NULL,
        user_id      INTEGER NOT NULL,
        peer_id      INTEGER NOT NULL REFERENCES peers(id) ON DELETE CASCADE,
        pages        TEXT NOT NULL,
        dpi          INTEGER NOT NULL DEFAULT 300,
        name         TEXT NOT NULL,
        state        TEXT NOT NULL,
        page         INTEGER NOT NULL DEFAULT 0,
        error        TEXT,
        result_media TEXT,
        result_bytes INTEGER,
        text         TEXT,
        created_at   INTEGER NOT NULL,
        updated_at   INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_print_ocr_plugin ON print_ocr(plugin_id, updated_at);
      CREATE INDEX IF NOT EXISTS idx_print_ocr_peer ON print_ocr(peer_id, state);`,
    detect: (db) => hasColumn(db, 'print_jobs', 'media') && tableExists(db, 'print_ocr'),
  },
  {
    version: 141,
    name: 'gateway_locations',
    // Gateway-Standorte (services/gatewayLocations.js, docs/feature-gateway-locations.md):
    //   gateway_locations  where gateways stand — a name (unique, case-insensitive)
    //                      and an optional address: street (with house number),
    //                      postal_code, city, country (ISO 3166 alpha-2); epoch ms
    //   gateway_meta.location_id  the gateway's location; deleting a location
    //                      leaves its gateways without one (ON DELETE SET NULL).
    // Existing gateways start without a location. The peer group of a gateway
    // (peers.group_id) stays what it is — the assistant no longer sets it.
    sql: `
      CREATE TABLE IF NOT EXISTS gateway_locations (
        id          INTEGER PRIMARY KEY AUTOINCREMENT,
        name        TEXT NOT NULL,
        street      TEXT,
        postal_code TEXT,
        city        TEXT,
        country     TEXT,
        created_at  INTEGER NOT NULL,
        updated_at  INTEGER NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_gateway_locations_name ON gateway_locations(lower(name));
      ALTER TABLE gateway_meta ADD COLUMN location_id INTEGER REFERENCES gateway_locations(id) ON DELETE SET NULL;
      CREATE INDEX IF NOT EXISTS idx_gateway_meta_location ON gateway_meta(location_id);`,
    detect: (db) => tableExists(db, 'gateway_locations') && hasColumn(db, 'gateway_meta', 'location_id'),
  },
  {
    version: 142,
    name: 'event_loop_indexes',
    // Indexes for the background jobs that walked whole tables on the main
    // thread (a Drive with tens of thousands of files and previews):
    //   plugin_media_gone (target_id, remote_key)  the copy worker asks per
    //                      file whether a deletion is due under its key
    //                      (mediaAreas processTransfers) — without it a scan
    //                      of all deletions per file; next_at: the due ones
    //   plugin_media (local, target_id, bytes)     the cache sum (cacheStats)
    //   home_cache_blobs (priority, updated_at, sha256)  the stock of a gateway
    //                      in order, page by page (homeCache.stockOf)
    //   home_cache_blobs (plugin_id, media_id)     offers of a plugin's file
    //   home_cache_blobs.stamp  size and time of the preview file an offer
    //                      was made from: the hourly check reads only previews
    //                      that changed (refreshPreviewOffers)
    //   inetq_samples / inetq_hourly (t), dns_reports (at): the retention
    //                      deletes by time
    sql: `
      CREATE INDEX IF NOT EXISTS idx_plugin_media_gone_key ON plugin_media_gone(target_id, remote_key);
      CREATE INDEX IF NOT EXISTS idx_plugin_media_gone_due ON plugin_media_gone(next_at);
      CREATE INDEX IF NOT EXISTS idx_plugin_media_cached ON plugin_media(local, target_id, bytes);
      CREATE INDEX IF NOT EXISTS idx_home_cache_blobs_stock ON home_cache_blobs(priority DESC, updated_at DESC, sha256);
      CREATE INDEX IF NOT EXISTS idx_home_cache_blobs_media ON home_cache_blobs(plugin_id, media_id);
      ALTER TABLE home_cache_blobs ADD COLUMN stamp TEXT;
      CREATE INDEX IF NOT EXISTS idx_inetq_samples_t ON inetq_samples(t);
      CREATE INDEX IF NOT EXISTS idx_inetq_hourly_t ON inetq_hourly(t);
      CREATE INDEX IF NOT EXISTS idx_dns_reports_at ON dns_reports(at);`,
    detect: (db) => hasColumn(db, 'home_cache_blobs', 'stamp')
      && !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'idx_plugin_media_gone_key'").get(),
  },
  {
    version: 143,
    name: 'ip_block_failure_weight',
    // IP-Sperre (services/ipBlock.js): one row per failure with its points
    // instead of one row per point —
    //   weight        the points of the failure (1; a name without an account
    //                 counts with the setting "Unbekannte Benutzernamen", ten
    //                 404s of the access log once …)
    //   unknown_user  1: a login with a name or e-mail address that matches
    //                 no account (the ban says "unbekannte Benutzernamen"
    //                 when those brought most of the points)
    // Existing rows were one point each: weight 1.
    sql: `
      ALTER TABLE ip_block_failures ADD COLUMN weight INTEGER NOT NULL DEFAULT 1;
      ALTER TABLE ip_block_failures ADD COLUMN unknown_user INTEGER NOT NULL DEFAULT 0;`,
    detect: (db) => hasColumn(db, 'ip_block_failures', 'weight') && hasColumn(db, 'ip_block_failures', 'unknown_user'),
  },
  {
    version: 144,
    name: 'notify_read_via',
    // Benachrichtigungen (docs/feature-notification-center.md "Gelesen-Abgleich"):
    // where the "gelesen" of a delivery row comes from —
    //   read_via  'self'      the device itself sent read/dismissed (ack)
    //             'device'    the person read it on another of their devices
    //             'portal'    the person read it in the portal ("Gelesen",
    //                         "Alle als gelesen")
    //             'elsewhere' read on another device or in the portal — rows
    //                         from before this column (origin not recorded)
    //             NULL        not read (yet)
    // The admin's Zustellprotokoll shows a row not read by the device itself
    // as "Anderswo gelesen" and does not count it as delivered.
    // Existing rows: the origin was never stored. A device's own ack always
    // set delivered_at, the read-sync never did — so a read row without
    // delivered_at was read elsewhere; all other read rows count as 'self'
    // (a row the device had received and that was then read elsewhere cannot
    // be told apart any more).
    sql: `
      ALTER TABLE notification_deliveries ADD COLUMN read_via TEXT;
      UPDATE notification_deliveries SET read_via = CASE WHEN delivered_at IS NULL THEN 'elsewhere' ELSE 'self' END
        WHERE read_at IS NOT NULL;`,
    detect: (db) => hasColumn(db, 'notification_deliveries', 'read_via'),
  },
  {
    version: 145,
    name: 'vpn_dns',
    // DNS protection for VPN devices (services/vpnDns.js, plugin API
    // gc.vpnDns, permissions.vpnDns) —
    //   vpn_dns            one row: the settings (JSON, normalised on read)
    //   vpn_dns_pauses     "Unterbrechen": scope 'all' (target_id 0) | 'peer'
    //                      | 'user'; until_at NULL = until switched on again
    //   vpn_dns_stats_day  counters per day in the server's time zone, the
    //                      top blocked domains (JSON) — nothing per device
    //   vpn_dns_peer_day   counters per device and day — only written while
    //                      the query log is on
    //   vpn_dns_log        the query log (off by default; retention in the
    //                      settings, deleted when it is switched off)
    sql: `
      CREATE TABLE IF NOT EXISTS vpn_dns (
        id          INTEGER PRIMARY KEY CHECK (id = 1),
        settings    TEXT NOT NULL,
        updated_at  INTEGER
      );
      CREATE TABLE IF NOT EXISTS vpn_dns_pauses (
        scope       TEXT NOT NULL,
        target_id   INTEGER NOT NULL DEFAULT 0,
        until_at    INTEGER,
        by_user_id  INTEGER,
        by_name     TEXT,
        plugin_id   TEXT,
        automated   INTEGER NOT NULL DEFAULT 0,
        created_at  INTEGER NOT NULL,
        PRIMARY KEY (scope, target_id)
      );
      CREATE TABLE IF NOT EXISTS vpn_dns_stats_day (
        day         TEXT PRIMARY KEY,
        queries     INTEGER NOT NULL DEFAULT 0,
        blocked     INTEGER NOT NULL DEFAULT 0,
        cached      INTEGER NOT NULL DEFAULT 0,
        top         TEXT,
        by_profile  TEXT,
        updated_at  INTEGER
      );
      CREATE TABLE IF NOT EXISTS vpn_dns_peer_day (
        day         TEXT NOT NULL,
        peer_id     INTEGER NOT NULL,
        queries     INTEGER NOT NULL DEFAULT 0,
        blocked     INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (day, peer_id)
      );
      CREATE TABLE IF NOT EXISTS vpn_dns_log (
        id          INTEGER PRIMARY KEY AUTOINCREMENT,
        at          INTEGER NOT NULL,
        peer_id     INTEGER,
        name        TEXT NOT NULL,
        type        TEXT,
        action      TEXT NOT NULL,
        reason      TEXT,
        profile_id  TEXT,
        list        TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_vpn_dns_log_at ON vpn_dns_log(at);
      CREATE INDEX IF NOT EXISTS idx_vpn_dns_log_peer ON vpn_dns_log(peer_id, id);`,
    detect: (db) => ['vpn_dns', 'vpn_dns_pauses', 'vpn_dns_stats_day', 'vpn_dns_peer_day', 'vpn_dns_log']
      .every((t) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(t)),
  },
  {
    version: 146,
    name: 'vpn_dns_block_scope',
    // DNS protection: what blocked a query —
    //   vpn_dns_stats_day.by_reason  blocked queries of the day by kind (JSON:
    //                                list, denyAll, denyProfile, schedule, other)
    //   vpn_dns_log.scope            an own entry ("Immer gesperrt" / "Immer
    //                                erlaubt") held for everybody ('all') or
    //                                only in the profile ('profile'); NULL
    //                                for everything else and for older rows
    sql: `
      ALTER TABLE vpn_dns_stats_day ADD COLUMN by_reason TEXT;
      ALTER TABLE vpn_dns_log ADD COLUMN scope TEXT;`,
    detect: (db) => hasColumn(db, 'vpn_dns_stats_day', 'by_reason') && hasColumn(db, 'vpn_dns_log', 'scope'),
  },
  {
    version: 147,
    name: 'pihole_integration_removed',
    // The Pi-hole integration is gone (replaced by the DNS protection):
    //   settings pihole_config (URLs, the instances' app passwords),
    //            pihole_blocking_desired, portal.widget.pihole → deleted
    //   api_tokens / client_enrollment_codes: the scopes `pihole` and
    //            `pihole:control` are taken out of the stored lists
    // An installation that had Pi-hole set up gets one activity entry and the
    // setting pihole_removed.notice = '1' (the dashboard notice, until an
    // administrator closes it). The work is done in JS (JSON columns) by
    // services/piholeRemoval.js purge(), which the server also calls at every
    // start — a backup from before this migration brings the rows back.
    // dnsmasq.conf is not touched here: services/dnsChain.js takes a Pi-hole
    // chain out at the start of the server.
    sql: `DELETE FROM settings WHERE key = 'pihole_blocking_desired';`,
    run: (db) => { require('../services/piholeRemoval').purge(db); },
  },
  {
    version: 148,
    name: 'bridge_messages',
    // Messenger bridges, stage 3 (services/bridges/events.js):
    //   bridge_rooms   a room a bridge made for a GateControl person on the
    //                  internal homeserver ↔ the reference a plugin knows the
    //                  chat by. No names, no numbers — ids only.
    //   bridge_inbox   neutral events a plugin has not fetched yet; payload is
    //                  sealed (AES-256-GCM, key derived from the bridges'
    //                  master key in /data/bridges/secrets.json). Rows go when
    //                  the plugin acknowledged them.
    //   bridge_txns    the ids of the homeserver's last transactions, so one
    //                  that is sent twice is taken once.
    sql: `
      CREATE TABLE IF NOT EXISTS bridge_rooms (
        room_id TEXT PRIMARY KEY,
        ref TEXT NOT NULL UNIQUE,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        network TEXT NOT NULL,
        kind TEXT NOT NULL DEFAULT 'direct',
        state TEXT NOT NULL DEFAULT 'joined',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_bridge_rooms_user ON bridge_rooms (user_id, network);
      CREATE TABLE IF NOT EXISTS bridge_inbox (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        at INTEGER NOT NULL,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        network TEXT NOT NULL,
        payload TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS bridge_txns (
        id TEXT PRIMARY KEY,
        at INTEGER NOT NULL
      );`,
    detect: (db) => tableExists(db, 'bridge_rooms') && tableExists(db, 'bridge_inbox') && tableExists(db, 'bridge_txns'),
  },
  {
    version: 149,
    name: 'bridge_history_media',
    // Messenger bridges, stage 5 (services/bridges/events.js):
    //   bridge_backlog  older messages (history) a person wanted, sealed like bridge_inbox, until the plugin takes
    //                   them — in small portions at night, or at once before a new message of the same chat
    //   bridge_media    the files of the rooms as the homeserver keeps them (address and person, no name), so the
    //                   server can delete its copy at the homeserver once the plugin took it over
    // Plugin media areas: `sealed` = the plugin wants the files of this area kept sealed on every target (never as
    // readable files on a NAS) — the messenger's files from other people's chats.
    sql: `
      CREATE TABLE IF NOT EXISTS bridge_backlog (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        at INTEGER NOT NULL,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        network TEXT NOT NULL,
        chat TEXT NOT NULL,
        payload TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_bridge_backlog_chat ON bridge_backlog (user_id, chat, seq);
      CREATE TABLE IF NOT EXISTS bridge_media (
        mxc TEXT NOT NULL,
        user_id INTEGER NOT NULL,
        at INTEGER NOT NULL,
        state TEXT NOT NULL,
        PRIMARY KEY (mxc, user_id)
      );
      ALTER TABLE plugin_media_areas ADD COLUMN sealed INTEGER NOT NULL DEFAULT 0;`,
    detect: (db) => tableExists(db, 'bridge_backlog') && tableExists(db, 'bridge_media') && hasColumn(db, 'plugin_media_areas', 'sealed'),
  },
  {
    version: 150,
    name: 'bridge_rooms_channel',
    // Messenger bridges, gc.bridges version 7 (services/bridges/events.js): what the room's state says about a chat.
    //   channel    1 a channel the person follows (only the channel writes), 0 a chat or group, NULL not looked at yet
    //              (a room from before this version — events.refreshRooms fills it in, a few per tick)
    //   read_only  1 the person may not write (power levels: a channel, a group where only admins write)
    sql: `
      ALTER TABLE bridge_rooms ADD COLUMN channel INTEGER;
      ALTER TABLE bridge_rooms ADD COLUMN read_only INTEGER NOT NULL DEFAULT 0;`,
    detect: (db) => hasColumn(db, 'bridge_rooms', 'channel') && hasColumn(db, 'bridge_rooms', 'read_only'),
  },
  {
    version: 151,
    name: 'user_profile',
    // The user profile (docs/feature-user-profile.md, services/profile.js), kept by the person in the portal
    // ("Mein Profil") and in the apps:
    //   users.first_name / last_name / about   freely chosen; about ≤ 140 characters
    //   users.birthday                         'YYYY-MM-DD', or '--MM-DD' without a year; birthday_year_hidden: the
    //                                          year is known but nobody else sees it
    //   users.profile_visibility               JSON { field: 'self' | 'family' | 'all' } (missing = the default)
    //   users.recognize_by_whatsapp / _phone   the two consents of "Erkennung" (both off), *_at when answered
    //   user_phones   up to 5 numbers: the number encrypted with the server's key (number_enc), a keyed hash of the
    //                 E.164 form to compare (number_hash, never the number), kind, visibility (none / family / all),
    //                 use_for_recognition and the state (unconfirmed / whatsapp / admin / directory)
    //   user_emails   up to 3 further addresses; a code (SHA-256 at rest) confirms one when the server can send mail
    //   user_bridge_selves  the keyed hash of the number of a person's own linked messenger login (whoami) — for
    //                 "Bestätigt über dein WhatsApp" and the recognition by the own WhatsApp; never the number
    // Everything goes with the user (ON DELETE CASCADE).
    sql: `
      ALTER TABLE users ADD COLUMN first_name TEXT;
      ALTER TABLE users ADD COLUMN last_name TEXT;
      ALTER TABLE users ADD COLUMN about TEXT;
      ALTER TABLE users ADD COLUMN birthday TEXT;
      ALTER TABLE users ADD COLUMN birthday_year_hidden INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE users ADD COLUMN profile_visibility TEXT;
      ALTER TABLE users ADD COLUMN recognize_by_whatsapp INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE users ADD COLUMN recognize_by_whatsapp_at TEXT;
      ALTER TABLE users ADD COLUMN recognize_by_phone INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE users ADD COLUMN recognize_by_phone_at TEXT;
      CREATE TABLE IF NOT EXISTS user_phones (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        kind TEXT NOT NULL DEFAULT 'mobile',
        number_enc TEXT NOT NULL,
        number_hash TEXT NOT NULL,
        visibility TEXT NOT NULL DEFAULT 'none',
        use_for_recognition INTEGER NOT NULL DEFAULT 1,
        state TEXT NOT NULL DEFAULT 'unconfirmed',
        confirmed_at TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now')),
        UNIQUE (user_id, number_hash)
      );
      CREATE INDEX IF NOT EXISTS idx_user_phones_hash ON user_phones (number_hash);
      CREATE TABLE IF NOT EXISTS user_emails (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        address TEXT NOT NULL,
        address_lc TEXT NOT NULL,
        state TEXT NOT NULL DEFAULT 'unconfirmed',
        code_hash TEXT,
        code_expires_at INTEGER,
        code_tries INTEGER NOT NULL DEFAULT 0,
        confirmed_at TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        UNIQUE (user_id, address_lc)
      );
      CREATE TABLE IF NOT EXISTS user_bridge_selves (
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        network TEXT NOT NULL,
        number_hash TEXT NOT NULL,
        seen_at TEXT NOT NULL DEFAULT (datetime('now')),
        PRIMARY KEY (user_id, network, number_hash)
      );
      CREATE INDEX IF NOT EXISTS idx_user_bridge_selves_hash ON user_bridge_selves (number_hash);`,
    detect: (db) => hasColumn(db, 'users', 'recognize_by_phone') && tableExists(db, 'user_phones') && tableExists(db, 'user_emails') && tableExists(db, 'user_bridge_selves'),
  },
  {
    version: 152,
    name: 'remote_host_api',
    // gc.remote, version 1 (services/remote, docs/plugins.md "Remote access") — the core part of the plugin
    // "Fernzugriff" (gatecontrol-remote). The old tables rdp_routes / rdp_sessions stay as they are.
    //   remote_vault       passwords and SSH keys of a plugin's remote targets, encrypted with the server key
    //                      (secret_enc, JSON); the plugin only holds the handle. source: an idempotency key of the
    //                      built-in data import ("rdp_route:<id>"), unique per plugin
    //   remote_sessions    one row per opened tunnel of a gc.remote session (like rdp_sessions per connection):
    //                      the plugin's target id, the person, protocol, view/control, heartbeat, end reason
    //   remote_listeners   L4 listeners (routes, route_type l4, through a gateway) a plugin asked for with
    //                      gc.remote.listener; shared = 1: an existing route (e.g. of an old RDP route) was reused
    //                      and is never removed with the listener
    //   remote_recordings  recordings of sessions — empty until recording comes (stage 3); the host API reads it
    sql: `
      CREATE TABLE IF NOT EXISTS remote_vault (
        handle TEXT PRIMARY KEY,
        plugin_id TEXT NOT NULL,
        label TEXT,
        source TEXT,
        secret_enc TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_remote_vault_plugin ON remote_vault (plugin_id);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_remote_vault_source ON remote_vault (plugin_id, source) WHERE source IS NOT NULL;
      CREATE TABLE IF NOT EXISTS remote_sessions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        plugin_id TEXT NOT NULL,
        target_id TEXT NOT NULL,
        target_name TEXT,
        user_id INTEGER,
        protocol TEXT NOT NULL,
        mode TEXT NOT NULL DEFAULT 'control',
        record INTEGER NOT NULL DEFAULT 0,
        via TEXT NOT NULL DEFAULT 'browser',
        status TEXT NOT NULL DEFAULT 'active',
        started_at TEXT NOT NULL DEFAULT (datetime('now')),
        last_heartbeat TEXT,
        ended_at TEXT,
        duration_seconds INTEGER,
        end_reason TEXT,
        client_ip TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_remote_sessions_status ON remote_sessions (status);
      CREATE INDEX IF NOT EXISTS idx_remote_sessions_plugin ON remote_sessions (plugin_id, started_at DESC);
      CREATE TABLE IF NOT EXISTS remote_listeners (
        plugin_id TEXT NOT NULL,
        key TEXT NOT NULL,
        route_id INTEGER NOT NULL,
        shared INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        PRIMARY KEY (plugin_id, key)
      );
      CREATE TABLE IF NOT EXISTS remote_recordings (
        id TEXT PRIMARY KEY,
        plugin_id TEXT NOT NULL,
        session_id INTEGER,
        target_id TEXT,
        user_id INTEGER,
        protocol TEXT,
        format TEXT,
        bytes INTEGER NOT NULL DEFAULT 0,
        path TEXT,
        started_at TEXT,
        ended_at TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      CREATE INDEX IF NOT EXISTS idx_remote_recordings_plugin ON remote_recordings (plugin_id, created_at DESC);`,
    detect: (db) => tableExists(db, 'remote_vault') && tableExists(db, 'remote_sessions') && tableExists(db, 'remote_listeners') && tableExists(db, 'remote_recordings'),
  },
  {
    version: 153,
    name: 'remote_stage3',
    // gc.remote, version 3 (stage 3 of the plugin "Fernzugriff": SSH terminal and recordings)
    //   remote_host_keys   the pinned SSH host key of a target (per plugin and target id): alg + SHA-256 of the
    //                      key as OpenSSH prints it. source: trust (a person confirmed it on the first connection)
    //                      | plugin (gc.remote.hostKeys.pin). A key that differs blocks every connection.
    //   remote_sessions    engine: guac (guacd) | term (the SSH terminal of the core); recording_id of the session
    //   remote_recordings  key_enc: the file key, wrapped with a key derived from the server secret (like plugin
    //                      media); status: recording | sealing | ready | failed; duration_seconds; plain_bytes
    sql: `
      CREATE TABLE IF NOT EXISTS remote_host_keys (
        plugin_id TEXT NOT NULL,
        target_id TEXT NOT NULL,
        alg TEXT NOT NULL,
        sha256 TEXT NOT NULL,
        source TEXT NOT NULL DEFAULT 'trust',
        pinned_by INTEGER,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        PRIMARY KEY (plugin_id, target_id)
      );
      ALTER TABLE remote_sessions ADD COLUMN engine TEXT NOT NULL DEFAULT 'guac';
      ALTER TABLE remote_sessions ADD COLUMN recording_id TEXT;
      ALTER TABLE remote_recordings ADD COLUMN key_enc TEXT;
      ALTER TABLE remote_recordings ADD COLUMN status TEXT NOT NULL DEFAULT 'ready';
      ALTER TABLE remote_recordings ADD COLUMN duration_seconds INTEGER;
      ALTER TABLE remote_recordings ADD COLUMN plain_bytes INTEGER;
      CREATE INDEX IF NOT EXISTS idx_remote_recordings_created ON remote_recordings (created_at);`,
    detect: (db) => tableExists(db, 'remote_host_keys') && hasColumn(db, 'remote_sessions', 'engine') && hasColumn(db, 'remote_recordings', 'plain_bytes'),
  },
  {
    version: 154,
    name: 'profile_avatar_visibility',
    // "Wer sieht dein Bild?" (docs/feature-avatars.md, services/avatars.js): users.profile_visibility gets the key
    // `avatar` — 'all' | 'contacts' | 'family' | 'self'. No new column, no new table: a missing key means "not chosen
    // yet" (= 'all', and a plugin may still hand over its old setting once — profile.adoptAvatarLevel). This
    // migration only makes the column safe to read with json_extract: broken JSON goes (the defaults apply), an
    // unknown avatar value goes.
    sql: `
      UPDATE users SET profile_visibility = NULL
        WHERE profile_visibility IS NOT NULL AND json_valid(profile_visibility) = 0;
      UPDATE users SET profile_visibility = json_remove(profile_visibility, '$.avatar')
        WHERE profile_visibility IS NOT NULL AND json_type(profile_visibility, '$.avatar') IS NOT NULL
          AND (json_type(profile_visibility, '$.avatar') <> 'text'
            OR json_extract(profile_visibility, '$.avatar') NOT IN ('all', 'contacts', 'family', 'self'));`,
    detect: () => false,
  },
  {
    version: 155,
    name: 'bridges_signal',
    // Messenger bridges, stage 7a (Signal; Telegram follows with 7b) — "Erkennen" per network (services/profile.js):
    //   users.recognize_by_signal / _telegram   the consent "an meinem verknüpften Signal / Telegram" (off), *_at when
    //                                           answered — like recognize_by_whatsapp
    //   user_bridge_accounts   the keyed hash of the fixed account id of a person's own linked login at a service
    //                          (Signal: the ACI) — "eigenes Signal" compares it with a contact's; never the id itself
    // Goes with the user (ON DELETE CASCADE).
    sql: `
      ALTER TABLE users ADD COLUMN recognize_by_signal INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE users ADD COLUMN recognize_by_signal_at TEXT;
      ALTER TABLE users ADD COLUMN recognize_by_telegram INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE users ADD COLUMN recognize_by_telegram_at TEXT;
      CREATE TABLE IF NOT EXISTS user_bridge_accounts (
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        network TEXT NOT NULL,
        account_hash TEXT NOT NULL,
        seen_at TEXT NOT NULL DEFAULT (datetime('now')),
        PRIMARY KEY (user_id, network, account_hash)
      );
      CREATE INDEX IF NOT EXISTS idx_user_bridge_accounts_hash ON user_bridge_accounts (network, account_hash);`,
    detect: (db) => hasColumn(db, 'users', 'recognize_by_telegram_at') && tableExists(db, 'user_bridge_accounts'),
  },
  {
    version: 156,
    name: 'bridge_rooms_status',
    // Messenger bridges, gc.bridges version 12 (services/bridges/events.js "WhatsApp status"):
    //   status   1 the room of the contacts' WhatsApp status updates (status@broadcast at the bridge) — chat.status
    // Such a room known from before fitted none of the ids and was kept as a direct chat: every WhatsApp room of kind
    // 'direct' is looked at once more (channel NULL → events.refreshRooms, a few per tick), so it turns into the status
    // room at once and not only with the next status update. The others stay what they are.
    sql: `
      ALTER TABLE bridge_rooms ADD COLUMN status INTEGER NOT NULL DEFAULT 0;
      UPDATE bridge_rooms SET channel = NULL WHERE network = 'whatsapp' AND kind = 'direct';`,
    detect: (db) => hasColumn(db, 'bridge_rooms', 'status'),
  },
  {
    version: 157,
    name: 'client_enrollment_tickets',
    // gc.remote version 9 (services/remote/enrollment.js): a plugin (the "Fernzugriff" of an administrator) issues a
    // device code for the Linux agent and follows it by a ticket — waiting, redeemed, expired, revoked:
    //   ticket            'ce_' + 32 hex, the plugin's handle of the code (NULL for codes of the admin UI and the app)
    //   ticket_plugin     the plugin that issued it — only it reads and revokes the ticket
    //   revoked_at        ms; the code is dead (enrollment.revoke: „Neuer Code“, „Code zurückziehen“)
    //   redeemed_peer_id  the peer the redeem took or created (peer_id stays the one named at issue, NULL = new)
    //   redeemed_platform the platform the redeeming client sent
    sql: `
      ALTER TABLE client_enrollment_codes ADD COLUMN ticket TEXT;
      ALTER TABLE client_enrollment_codes ADD COLUMN ticket_plugin TEXT;
      ALTER TABLE client_enrollment_codes ADD COLUMN revoked_at INTEGER;
      ALTER TABLE client_enrollment_codes ADD COLUMN redeemed_peer_id INTEGER;
      ALTER TABLE client_enrollment_codes ADD COLUMN redeemed_platform TEXT;
      CREATE UNIQUE INDEX IF NOT EXISTS idx_client_enrollment_codes_ticket ON client_enrollment_codes(ticket) WHERE ticket IS NOT NULL;`,
    detect: (db) => hasColumn(db, 'client_enrollment_codes', 'redeemed_platform'),
  },
  {
    version: 158,
    name: 'user_places',
    // "Meine Orte" in the user profile (docs/feature-user-profile.md "Meine Orte", services/places.js): a person's
    // places, kept once and offered by every plugin and app (gc.places, the reference 'profile:<id>'):
    //   user_places        name (1–60, unique per person without regard to case: name_lc), icon, lat / lon (always
    //                      set, never 0/0), radius_m (50–2000), address (optional), visibility (self / family / all),
    //                      source (manual / notizen / familie / messenger) and source_ref (where an imported place
    //                      came from — gc.places.importFor is idempotent over source + source_ref), last_used_at
    //   user_place_usage   "Genutzt von": what a plugin keeps at a place (gc.places.reportUsage) — plugin, kind, count
    // Everything goes with the user, the usage with its place (ON DELETE CASCADE).
    sql: `
      CREATE TABLE IF NOT EXISTS user_places (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        name_lc TEXT NOT NULL,
        icon TEXT NOT NULL DEFAULT 'pin',
        lat REAL NOT NULL,
        lon REAL NOT NULL,
        radius_m INTEGER NOT NULL DEFAULT 150,
        address TEXT,
        visibility TEXT NOT NULL DEFAULT 'self',
        source TEXT NOT NULL DEFAULT 'manual',
        source_ref TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now')),
        last_used_at TEXT,
        UNIQUE (user_id, name_lc)
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_user_places_source ON user_places (user_id, source, source_ref) WHERE source_ref IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_user_places_visibility ON user_places (visibility);
      CREATE TABLE IF NOT EXISTS user_place_usage (
        place_id INTEGER NOT NULL REFERENCES user_places(id) ON DELETE CASCADE,
        plugin TEXT NOT NULL,
        kind TEXT NOT NULL,
        count INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL DEFAULT (datetime('now')),
        PRIMARY KEY (place_id, plugin, kind)
      );`,
    detect: (db) => tableExists(db, 'user_places') && tableExists(db, 'user_place_usage'),
  },
  {
    version: 159,
    name: 'gateway_target_peer_xor_pool',
    // A gateway route goes through a pinned gateway OR a gateway pool, never
    // both (services/routes.js assertGatewayTarget, services/rdp.js
    // gatewayTargetErrors). Before that rule a switch gateway → pool kept the
    // gateway next to the pool (routes.update set the target per COALESCE):
    // Caddy dialled the pool, but getGatewayConfig still gave the old gateway
    // the listener and the WoL MAC. Such rows keep the pool — the target Caddy
    // used — and drop the gateway: routes.target_peer_id and
    // rdp_routes.gateway_peer_id become NULL where a pool is set. Data only,
    // idempotent; no detect (a database without migration history runs it).
    sql: `
      UPDATE routes SET target_peer_id = NULL, updated_at = datetime('now')
        WHERE target_pool_id IS NOT NULL AND target_peer_id IS NOT NULL;
      UPDATE rdp_routes SET gateway_peer_id = NULL, updated_at = datetime('now')
        WHERE gateway_pool_id IS NOT NULL AND gateway_peer_id IS NOT NULL;`,
  },
  {
    version: 160,
    name: 'pihole_only_tokens_removed',
    // Migration 147 took the Pi-hole scopes out of the stored tokens; a token
    // that only had Pi-hole rights was left with an empty list and can do
    // nothing. It is deleted now, with an activity entry each ("token_deleted",
    // source system); unused setup codes without any scope go too.
    // services/piholeRemoval.js dropEmptyTokens(), which purge() also runs at
    // every start and after a restore.
    sql: `DELETE FROM client_enrollment_codes WHERE consumed_at IS NULL AND scopes = '[]';`,
    run: (db) => { require('../services/piholeRemoval').dropEmptyTokens(db); },
  },
  {
    version: 161,
    name: 'edge_optional_capabilities',
    // plugin.json edge.optionalCapabilities (services/edge/manifest.js): what a plugin asks for later, per gateway,
    // and an administrator confirms on its own (Gateways › Gateway › Edge-Plugins, „Zusätzliche Rechte (optional)“):
    //   opt_caps_list   JSON list of the confirmed optional keys (e.g. "mqtt.topic:zigbee2mqtt/#") — never part of
    //                   caps_list, so they never cause update_pending
    //   opt_requests    JSON { key: ms } — the last gc.edge.requestCapability per key (one admin note per day)
    sql: `
      ALTER TABLE edge_assignments ADD COLUMN opt_caps_list TEXT;
      ALTER TABLE edge_assignments ADD COLUMN opt_requests TEXT;`,
    detect: (db) => hasColumn(db, 'edge_assignments', 'opt_requests'),
  },
  {
    version: 162,
    name: 'license_disabled_marks',
    // The licence fallback (services/license.js enforceLimitsInternal) switches
    // the newest peers / routes / gateway pools over the limit off and marks
    // them license_disabled = 1; they come back on by themselves once a
    // licence allows them again. Switching one on by any other way (toggle,
    // edit, restore) clears the mark through the triggers, so an entry an
    // administrator turns off later is never switched on by the licence.
    sql: `
      ALTER TABLE peers ADD COLUMN license_disabled INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE routes ADD COLUMN license_disabled INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE gateway_pools ADD COLUMN license_disabled INTEGER NOT NULL DEFAULT 0;
      CREATE TRIGGER IF NOT EXISTS peers_license_mark_clear AFTER UPDATE OF enabled ON peers
        WHEN NEW.enabled = 1 AND NEW.license_disabled = 1
        BEGIN UPDATE peers SET license_disabled = 0 WHERE id = NEW.id; END;
      CREATE TRIGGER IF NOT EXISTS routes_license_mark_clear AFTER UPDATE OF enabled ON routes
        WHEN NEW.enabled = 1 AND NEW.license_disabled = 1
        BEGIN UPDATE routes SET license_disabled = 0 WHERE id = NEW.id; END;
      CREATE TRIGGER IF NOT EXISTS gateway_pools_license_mark_clear AFTER UPDATE OF enabled ON gateway_pools
        WHEN NEW.enabled = 1 AND NEW.license_disabled = 1
        BEGIN UPDATE gateway_pools SET license_disabled = 0 WHERE id = NEW.id; END;`,
    detect: (db) => hasColumn(db, 'peers', 'license_disabled') && hasColumn(db, 'routes', 'license_disabled')
      && hasColumn(db, 'gateway_pools', 'license_disabled'),
  },
  {
    version: 163,
    name: 'gateway_transcode',
    // „Videos umwandeln“ (services/homeTranscode.js, the gateway's docs/transcode.md): the last report of the
    // service umwandeln per gateway (POST /api/v1/gateway/transcode/report) — the state without the trash in
    // `report`, the trash on its own (a report leaves it out while it did not change).
    sql: `
      CREATE TABLE IF NOT EXISTS gateway_transcode (
        peer_id      INTEGER PRIMARY KEY REFERENCES peers(id) ON DELETE CASCADE,
        report       TEXT NOT NULL DEFAULT '{}',
        trash        TEXT,
        reported_at  INTEGER NOT NULL
      );`,
    detect: (db) => tableExists(db, 'gateway_transcode'),
  },
  {
    version: 164,
    name: 'household_devices',
    // Fernseher als Haushaltsgeräte (services/household.js, docs/feature-household-devices.md): a GateControl TV
    // belongs to nobody — its token and its VPN peer belong to the household account, the core only hands it what a
    // plugin declares for household devices (plugin.json app.household).
    //   api_tokens.device_role        'personal' (default) | 'household'
    //   api_tokens.set_up_by          who paired the device (display and log only; never a right)
    //   api_tokens.device_role_pinned 1: an administrator chose the role — the automatic conversion leaves it alone
    //   users.system_account          'household': the household account — no login, no portal, no app sign-in,
    //                                 not in the people lists; owner of every household device
    //   client_enrollment_codes.device_role / set_up_by   a setup code of the TV pairing that mints a household device
    // The existing TVs are converted at the start (household.atStart), not here: it needs the account and the hooks.
    sql: `
      ALTER TABLE api_tokens ADD COLUMN device_role TEXT NOT NULL DEFAULT 'personal';
      ALTER TABLE api_tokens ADD COLUMN set_up_by INTEGER REFERENCES users(id) ON DELETE SET NULL;
      ALTER TABLE api_tokens ADD COLUMN device_role_pinned INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE users ADD COLUMN system_account TEXT;
      ALTER TABLE client_enrollment_codes ADD COLUMN device_role TEXT;
      ALTER TABLE client_enrollment_codes ADD COLUMN set_up_by INTEGER;
      CREATE INDEX IF NOT EXISTS idx_api_tokens_device_role ON api_tokens(device_role);`,
    detect: (db) => hasColumn(db, 'api_tokens', 'device_role') && hasColumn(db, 'users', 'system_account')
      && hasColumn(db, 'client_enrollment_codes', 'device_role'),
  },
  {
    version: 165,
    name: 'household_sessions',
    // Personal sign-in on household devices (services/householdSignin.js): a person signs in on a GateControl TV that
    // belongs to nobody (phone QR or person + portal PIN) and gets a short-lived session bound to that TV.
    //   household_sessions      token_id (the TV), user_id (the person), hash = SHA-256 of the session value (the value
    //                           itself is never stored), via 'phone' | 'pin', times in ms: created_at, last_used_at
    //                           (rolled at most once a minute), expires_at (created + 4 h), ended_at / ended_reason
    //   users.household_signin  1: an administrator allows this child (family group role 'child') to sign in on
    //                           household devices; everybody else may without it
    sql: `
      CREATE TABLE IF NOT EXISTS household_sessions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        token_id INTEGER NOT NULL REFERENCES api_tokens(id) ON DELETE CASCADE,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        hash TEXT NOT NULL UNIQUE,
        via TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        last_used_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        ended_at INTEGER,
        ended_reason TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_household_sessions_token ON household_sessions(token_id, ended_at);
      CREATE INDEX IF NOT EXISTS idx_household_sessions_user ON household_sessions(user_id, ended_at);
      ALTER TABLE users ADD COLUMN household_signin INTEGER NOT NULL DEFAULT 0;`,
    detect: (db) => tableExists(db, 'household_sessions') && hasColumn(db, 'users', 'household_signin'),
  },
  {
    version: 166,
    name: 'key_rotation',
    // "Schlüssel erneuern" (services/peers.js rotateKeys, services/gateways.js startRekey,
    // docs/feature-key-rotation.md): new key pair + PresharedKey on demand.
    //   peers.keys_rotated_at               when the keys were last renewed (UTC, datetime('now')); NULL = since creation
    //   peers.keys_fetched_at               first config load of the app after that (GET /api/v1/client/config)
    //   gateway_meta.rekey_*                keys waiting for the gateway: the public key, private key and PSK
    //                                       (encrypted like peers), mode 'auto' (the gateway fetches them with
    //                                       POST /api/v1/gateway/rekey, 15 min) or 'pairing' (active when the setup
    //                                       code is redeemed), requested / done / expired (epoch ms)
    sql: `
      ALTER TABLE peers ADD COLUMN keys_rotated_at TEXT;
      ALTER TABLE peers ADD COLUMN keys_fetched_at TEXT;
      ALTER TABLE gateway_meta ADD COLUMN rekey_public_key TEXT;
      ALTER TABLE gateway_meta ADD COLUMN rekey_private_key_encrypted TEXT;
      ALTER TABLE gateway_meta ADD COLUMN rekey_preshared_key_encrypted TEXT;
      ALTER TABLE gateway_meta ADD COLUMN rekey_mode TEXT;
      ALTER TABLE gateway_meta ADD COLUMN rekey_requested_at INTEGER;
      ALTER TABLE gateway_meta ADD COLUMN rekey_done_at INTEGER;
      ALTER TABLE gateway_meta ADD COLUMN rekey_expired_at INTEGER;`,
    detect: (db) => hasColumn(db, 'peers', 'keys_rotated_at') && hasColumn(db, 'peers', 'keys_fetched_at')
      && hasColumn(db, 'gateway_meta', 'rekey_public_key') && hasColumn(db, 'gateway_meta', 'rekey_expired_at'),
  },
  {
    version: 167,
    name: 'wlan_guard',
    // "WLAN-Wächter" (Hausalarm, docs/feature-wlan-guard.md): the event log of a gateway's outage watcher (stage 1)
    // and, later, of its radio sensor "wlanwache" (stage 2), plus the incidents the server correlates from them.
    //   wlan_events     one row per log line of the portal: uid = the gateway's event id (duplicates of a retried
    //                   report are dropped), kind device|outage|alarm|clear|sensor|deauth|channel, level
    //                   info|medium|high|ok, at / end_at in epoch ms, incident_id (an alarm's lines), data JSON
    //                   (counters and device addresses only, never frames). 90 days, at most 1000 per gateway.
    //   wlan_incidents  the alarm of a collapse key wlan:<gateway> (kind 'attack') or wlan:<gateway>:sensor (kind
    //                   'sensor'): level medium|high, cause, started/ended, a clear waiting for the radio to stay
    //                   quiet (clear_pending_at), the last push, "Gesehen" (acked_at/acked_by), data JSON.
    sql: `
      CREATE TABLE IF NOT EXISTS wlan_incidents (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        peer_id INTEGER NOT NULL REFERENCES peers(id) ON DELETE CASCADE,
        kind TEXT NOT NULL,
        level TEXT NOT NULL,
        cause TEXT,
        started_at INTEGER NOT NULL,
        ended_at INTEGER,
        clear_pending_at INTEGER,
        last_push_at INTEGER,
        acked_at INTEGER,
        acked_by TEXT,
        data TEXT,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_wlan_incidents_open ON wlan_incidents(peer_id, kind, ended_at);
      CREATE TABLE IF NOT EXISTS wlan_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        peer_id INTEGER NOT NULL REFERENCES peers(id) ON DELETE CASCADE,
        uid TEXT NOT NULL,
        kind TEXT NOT NULL,
        level TEXT NOT NULL,
        at INTEGER NOT NULL,
        end_at INTEGER,
        incident_id INTEGER,
        data TEXT,
        created_at INTEGER NOT NULL,
        UNIQUE (peer_id, uid)
      );
      CREATE INDEX IF NOT EXISTS idx_wlan_events_peer_at ON wlan_events(peer_id, at);`,
    detect: (db) => tableExists(db, 'wlan_events') && tableExists(db, 'wlan_incidents'),
  },
  {
    version: 168,
    name: 'home_alarm_events',
    // Hausalarm for plugins (permissions.homeAlarm, services/homeAlarm.js, docs/plugins.md "Home alarm"): one row
    // per transition of a WLAN-Wächter incident that the hook homeAlarm announced — raised (new or a higher level)
    // or cleared. id = the cursor `seq` of gc.homeAlarm.events({ after }) (AUTOINCREMENT: never reused, also after
    // pruning); uid = the event id 'wa:<gateway>:<incident>:<level>' (a transition is recorded once); payload = the
    // hook's payload (counters only, never MAC or BSSID). Kept 24 hours.
    sql: `
      CREATE TABLE IF NOT EXISTS home_alarm_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        uid TEXT NOT NULL UNIQUE,
        peer_id INTEGER NOT NULL,
        incident_id INTEGER NOT NULL,
        type TEXT NOT NULL,
        level TEXT NOT NULL,
        kind TEXT NOT NULL,
        at INTEGER NOT NULL,
        payload TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_home_alarm_events_at ON home_alarm_events(at);
      CREATE INDEX IF NOT EXISTS idx_home_alarm_events_incident ON home_alarm_events(incident_id);`,
    detect: (db) => tableExists(db, 'home_alarm_events'),
  },
  {
    version: 169,
    name: 'uplink_events',
    // „Notleitung“ (services/uplinkFailover.js, docs/feature-uplink-failover.md): the events of the backup line
    // of each gateway — failover, restored, backup_down/up, unstable, volume, both_down, test. uid = the
    // gateway's event id (a retried report is stored once); data = counters, times, causes — never an address.
    // Kept 90 days, at most 1000 rows per gateway.
    sql: `
      CREATE TABLE IF NOT EXISTS uplink_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        peer_id INTEGER NOT NULL REFERENCES peers(id) ON DELETE CASCADE,
        uid TEXT NOT NULL,
        kind TEXT NOT NULL,
        at INTEGER NOT NULL,
        data TEXT,
        created_at INTEGER NOT NULL,
        UNIQUE (peer_id, uid)
      );
      CREATE INDEX IF NOT EXISTS idx_uplink_events_peer_at ON uplink_events(peer_id, at);
      CREATE INDEX IF NOT EXISTS idx_uplink_events_kind_at ON uplink_events(kind, at);`,
    detect: (db) => tableExists(db, 'uplink_events'),
  },
  {
    version: 170,
    name: 'netwatch_guest',
    // "Gast (Besuch)" in the network watch (services/netwatch.js): a device of a friend who visits and may use
    // the WLAN. A mark beside the status, not a status of its own: a guest IS known (status 'known': no "new"
    // notice, not "Im Blick") — every place that asks for 'new' / 'known' / 'watch' stays as it is; the mark only
    // says "belongs to nobody of the household": no owner, never counting for presence (netwatch.update()
    // keeps guest = 1 → status 'known', owner_user_id NULL, presence 0). The merge of a home network
    // (mergedState) takes it with the other decisions. Existing rows stay as they are (0).
    sql: 'ALTER TABLE netwatch_devices ADD COLUMN guest INTEGER NOT NULL DEFAULT 0;',
    detect: (db) => hasColumn(db, 'netwatch_devices', 'guest'),
  },
  {
    version: 171,
    name: 'dhcp_events_leases',
    // „Adressvergabe (DHCP) durch GateControl“ (services/homeDhcp.js, docs/feature-home-dhcp.md): the events of
    // the DHCP role of a gateway (started, stopped, failed, foreign DHCP server, …; uid = the gateway's event id,
    // a retried report is stored once; kept 90 days, at most 1000 rows per gateway) and the last lease list the
    // gateway reported (one row per gateway, JSON). Admin view only.
    sql: `
      CREATE TABLE IF NOT EXISTS dhcp_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        peer_id INTEGER NOT NULL REFERENCES peers(id) ON DELETE CASCADE,
        uid TEXT NOT NULL,
        kind TEXT NOT NULL,
        at INTEGER NOT NULL,
        data TEXT,
        created_at INTEGER NOT NULL,
        UNIQUE (peer_id, uid)
      );
      CREATE INDEX IF NOT EXISTS idx_dhcp_events_peer_at ON dhcp_events(peer_id, at);
      CREATE TABLE IF NOT EXISTS dhcp_leases (
        peer_id INTEGER PRIMARY KEY REFERENCES peers(id) ON DELETE CASCADE,
        at INTEGER NOT NULL,
        started_at INTEGER,
        data TEXT NOT NULL DEFAULT '[]',
        updated_at INTEGER NOT NULL
      );`,
    detect: (db) => tableExists(db, 'dhcp_events') && tableExists(db, 'dhcp_leases'),
  },
  {
    version: 172,
    name: 'dhcp_ha_certs',
    // Ausfallschutz der Adressvergabe (DHCP-HA, services/homeDhcp.js, docs/feature-home-dhcp.md): the PUBLIC
    // certificate each gateway created for the lease sync with its partners (its private key never leaves the
    // gateway). The server hands every partner the certificates of the others — that list is what Kea trusts.
    sql: `
      CREATE TABLE IF NOT EXISTS dhcp_ha_certs (
        peer_id INTEGER PRIMARY KEY REFERENCES peers(id) ON DELETE CASCADE,
        cert TEXT NOT NULL,
        sha256 TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );`,
    detect: (db) => tableExists(db, 'dhcp_ha_certs'),
  },
  {
    version: 173,
    name: 'gateway_setup_extras',
    // Raspberry Pi with a LAN port, set up by server address + setup code (no setup file): what step 2 of
    // the assistant chose (own host name, time zone, SSH key, Zigbee off — JSON, services/gateways.js
    // setSetupExtras). It goes into the gateway.env of the pairing, the Pi image applies it.
    sql: `ALTER TABLE gateway_meta ADD COLUMN setup_extras TEXT;`,
    detect: (db) => hasColumn(db, 'gateway_meta', 'setup_extras'),
  },
  {
    version: 174,
    name: 'con10er_integration',
    // CON10ER integration (docs/feature-con10er-integration.md, services/con10er.js):
    //   gateway_meta.kind            'home' (every gateway so far) | 'container' (CON10ER container gateway)
    //   gateway_meta.managed_by      the CON10ER installation that owns the gateway (installation_id)
    //   gateway_meta.external_ref    CON10ER's id of the environment (host) the gateway runs on
    //   gateway_meta.transport       'tunnel' (WireGuard, as before) | 'direct' (mTLS to endpoint_host:endpoint_port)
    //                                | 'local' (same machine, plain HTTP to local_address from the heartbeat)
    //   gateway_meta.cert_not_after  end of the server certificate the gateway CA issued (transport direct)
    //   routes.managed_by / external_ref  routes owned by a CON10ER installation (locked fields, no host)
    //   routes.paths                 path routes of an HTTP entry: JSON [{ prefix, target_host, target_port, strip_prefix }]
    //   routes.managed_spec          the last RouteSpec CON10ER sent (canonical JSON) — PUT /routes compares against it
    //   api_tokens.installation_id   the installation an `integration` token is bound to (first POST /register)
    //   con10er_installations        name and version an installation reported
    sql: `
      ALTER TABLE gateway_meta ADD COLUMN kind TEXT NOT NULL DEFAULT 'home';
      ALTER TABLE gateway_meta ADD COLUMN managed_by TEXT;
      ALTER TABLE gateway_meta ADD COLUMN external_ref TEXT;
      ALTER TABLE gateway_meta ADD COLUMN transport TEXT NOT NULL DEFAULT 'tunnel';
      ALTER TABLE gateway_meta ADD COLUMN endpoint_host TEXT;
      ALTER TABLE gateway_meta ADD COLUMN endpoint_port INTEGER;
      ALTER TABLE gateway_meta ADD COLUMN local_address TEXT;
      ALTER TABLE gateway_meta ADD COLUMN cert_not_after TEXT;
      CREATE UNIQUE INDEX IF NOT EXISTS ux_gateway_meta_managed_ref ON gateway_meta(managed_by, external_ref) WHERE managed_by IS NOT NULL;
      ALTER TABLE routes ADD COLUMN managed_by TEXT;
      ALTER TABLE routes ADD COLUMN external_ref TEXT;
      ALTER TABLE routes ADD COLUMN paths TEXT;
      ALTER TABLE routes ADD COLUMN managed_spec TEXT;
      CREATE UNIQUE INDEX IF NOT EXISTS ux_routes_managed_ref ON routes(managed_by, external_ref) WHERE managed_by IS NOT NULL;
      ALTER TABLE api_tokens ADD COLUMN installation_id TEXT;
      CREATE TABLE IF NOT EXISTS con10er_installations (
        installation_id TEXT PRIMARY KEY,
        name TEXT,
        con10er_version TEXT,
        registered_at TEXT NOT NULL DEFAULT (datetime('now')),
        last_seen_at TEXT
      );`,
    detect: (db) => hasColumn(db, 'gateway_meta', 'transport') && hasColumn(db, 'routes', 'managed_by')
      && hasColumn(db, 'api_tokens', 'installation_id') && tableExists(db, 'con10er_installations'),
  },
  {
    version: 175,
    name: 'core_key_lines',
    // „GateControl-Schlüssel im Fernzugriff“ (docs/feature-gateway-ssh.md, services/gatewaySsh/lines.js): where a line
    // of the GateControl SSH key (the one key of the core) stands outside the gateways that pull it themselves —
    //   plugin_id    the plugin that named the target (gc.remote), or core:gateway-ssh for a Docker/Synology gateway
    //   target_id    the plugin's target id (dev-12) or gw-<peer id>
    //   kind         target (a device of the plugin) | agent (a Linux agent writes the line itself) | manual_gw
    //   account      the account whose authorized_keys holds the line; comment: the last word of the line
    //   target_json  the target as the plugin named it (normalised; never in an answer); from_json: from= addresses
    //   applied_json the fingerprints (SHA256:…) of the GateControl keys the line holds now
    //   state        ok | pending | offline | missing | error | line_present; helper: an agent that applies itself
    sql: `
      CREATE TABLE IF NOT EXISTS core_key_lines (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        plugin_id TEXT NOT NULL,
        target_id TEXT NOT NULL,
        target_name TEXT,
        kind TEXT NOT NULL DEFAULT 'target',
        account TEXT,
        comment TEXT NOT NULL,
        target_json TEXT,
        from_json TEXT,
        applied_json TEXT,
        offered_json TEXT,
        helper INTEGER NOT NULL DEFAULT 0,
        state TEXT NOT NULL DEFAULT 'pending',
        error TEXT,
        last_try_at TEXT,
        last_ok_at TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now')),
        UNIQUE (plugin_id, target_id)
      );`,
    detect: (db) => tableExists(db, 'core_key_lines'),
  },
  {
    version: 176,
    name: 'assistant',
    // KI-Assistent, step 1 (docs/feature-ki-assistent.md, services/assistant/): the history of a person. Wording with
    // the names, addresses and domains replaced; the mapping back apart from it — both encrypted with the server
    // key. Left out of every backup. Kept for the days of the setting, gone with the account.
    //   assistant_runs."trigger"   what started the run ('chat' in step 1)
    //   assistant_runs.tainted     the run read text other people or devices wrote
    //   assistant_runs.cost_microcents  millionths of a cent (EUR), as in ai_requests
    sql: `
      CREATE TABLE IF NOT EXISTS assistant_conversations (
        id TEXT PRIMARY KEY,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        title_encrypted TEXT,
        map_encrypted TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_assistant_conversations_user ON assistant_conversations(user_id, updated_at);
      CREATE TABLE IF NOT EXISTS assistant_runs (
        id TEXT PRIMARY KEY,
        conversation_id TEXT NOT NULL REFERENCES assistant_conversations(id) ON DELETE CASCADE,
        user_id INTEGER NOT NULL,
        "trigger" TEXT NOT NULL DEFAULT 'chat',
        state TEXT NOT NULL DEFAULT 'running',
        error_code TEXT,
        provider TEXT,
        model TEXT,
        effort TEXT,
        lookups INTEGER NOT NULL DEFAULT 0,
        tainted INTEGER NOT NULL DEFAULT 0,
        cost_microcents INTEGER NOT NULL DEFAULT 0,
        estimated INTEGER NOT NULL DEFAULT 0,
        data_encrypted TEXT,
        created_at INTEGER NOT NULL,
        ended_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_assistant_runs_conversation ON assistant_runs(conversation_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_assistant_runs_state ON assistant_runs(state);`,
    detect: (db) => tableExists(db, 'assistant_conversations') && tableExists(db, 'assistant_runs'),
  },
  {
    version: 177,
    name: 'storage_target_retired',
    // A storage target that is gone (docs/storage-targets.md "Retired targets", plugins/mediaAreas.js):
    //   storage_targets.retired_at       the administrator retired it: no access, nothing about it is dropped here
    //   storage_targets.failing_*        since when it fails (ms), whether the administrators were told, the error —
    //                                    kept over a restart (one message per outage, no copy dropped right after a start)
    //   storage_targets.removing_*       being removed for good since, files to go through, kept here, lost (removeForGood)
    //   plugin_media_changes.lost        a removed file whose bytes went with a storage target (nobody deleted it)
    sql: `
      ALTER TABLE storage_targets ADD COLUMN retired_at TEXT;
      ALTER TABLE storage_targets ADD COLUMN failing_since INTEGER;
      ALTER TABLE storage_targets ADD COLUMN failing_alerted INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE storage_targets ADD COLUMN failing_error TEXT;
      ALTER TABLE storage_targets ADD COLUMN removing_at TEXT;
      ALTER TABLE storage_targets ADD COLUMN removing_total INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE storage_targets ADD COLUMN removing_kept INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE storage_targets ADD COLUMN removing_lost INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE storage_targets ADD COLUMN removing_error TEXT;
      ALTER TABLE plugin_media_changes ADD COLUMN lost INTEGER NOT NULL DEFAULT 0;`,
    detect: (db) => hasColumn(db, 'storage_targets', 'retired_at') && hasColumn(db, 'plugin_media_changes', 'lost'),
  },
  {
    version: 178,
    name: 'gateway_update_failure',
    // Why the last self-update of a gateway failed, with its log (services/gatewayUpdateReport.js), JSON
    sql: `
      ALTER TABLE gateway_meta ADD COLUMN update_failure TEXT;
    `,
    detect: (db) => hasColumn(db, 'gateway_meta', 'update_failure'),
  },
  {
    version: 179,
    name: 'assistant_plans',
    // KI-Assistent, step 2 (docs/feature-ki-assistent-plaene.md, services/assistant/plans/): plans that wait for a
    // person. Apart from the conversation and without a link to the accounts: the proof outlives both. Left out of
    // every backup. One plan runs at a time (the partial unique index).
    //   assistant_plans.digest            what an approval is for (store.js digestOf)
    //   assistant_plans.request_session   hash of the login it was asked for in: another one confirms again
    //   assistant_plans.phase / back_to   a running plan applies or takes back; the state it returns to afterwards
    //   assistant_plan_steps.stand        what the place looked like when the plan was made, compared before the step
    //   assistant_plan_steps.was_mark / left_state   what the step changes, before and after it: taken back only while it is as left
    //   assistant_plan_steps.counted_at   the service was called (daily limit)
    //   log_problems.scope                'core': the mute holds for entries without a plugin only (logProblems.js)
    sql: `
      CREATE TABLE IF NOT EXISTS assistant_plans (
        id TEXT PRIMARY KEY,
        "trigger" TEXT NOT NULL DEFAULT 'chat',
        state TEXT NOT NULL DEFAULT 'open',
        phase TEXT,
        back_to TEXT,
        digest TEXT NOT NULL,
        tainted INTEGER NOT NULL DEFAULT 0,
        requested_by INTEGER,
        requested_name TEXT,
        request_session TEXT,
        conversation_id TEXT,
        run_id TEXT,
        request_host TEXT,
        approve_host TEXT,
        decision TEXT,
        decided_by INTEGER,
        decided_name TEXT,
        decided_at INTEGER,
        decided_via TEXT,
        approved_upto INTEGER NOT NULL DEFAULT 0,
        stop_requested INTEGER NOT NULL DEFAULT 0,
        undo_by INTEGER,
        undo_name TEXT,
        result_code TEXT,
        replaced_by TEXT,
        renewed_from TEXT,
        renewed_as TEXT,
        notified_at INTEGER,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        started_at INTEGER,
        ended_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_assistant_plans_state ON assistant_plans(state, created_at);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_assistant_plans_one_running ON assistant_plans(state) WHERE state = 'running';
      CREATE TABLE IF NOT EXISTS assistant_plan_steps (
        plan_id TEXT NOT NULL REFERENCES assistant_plans(id) ON DELETE CASCADE,
        n INTEGER NOT NULL,
        action TEXT NOT NULL,
        area TEXT NOT NULL,
        risk TEXT NOT NULL,
        reversible TEXT NOT NULL,
        params TEXT NOT NULL,
        stand TEXT NOT NULL,
        texts TEXT NOT NULL,
        state TEXT NOT NULL DEFAULT 'waiting',
        code TEXT,
        result TEXT,
        applied TEXT,
        was_mark TEXT,
        left_state TEXT,
        approved_name TEXT,
        started_at INTEGER,
        counted_at INTEGER,
        ended_at INTEGER,
        PRIMARY KEY (plan_id, n)
      );
      CREATE INDEX IF NOT EXISTS idx_assistant_plan_steps_counted ON assistant_plan_steps(counted_at);
      CREATE TABLE IF NOT EXISTS assistant_plan_events (
        plan_id TEXT NOT NULL REFERENCES assistant_plans(id) ON DELETE CASCADE,
        seq INTEGER NOT NULL,
        type TEXT NOT NULL,
        n INTEGER,
        at INTEGER NOT NULL,
        PRIMARY KEY (plan_id, seq)
      );
      CREATE TABLE IF NOT EXISTS assistant_action_stats (
        action TEXT PRIMARY KEY,
        approved INTEGER NOT NULL DEFAULT 0,
        rejected INTEGER NOT NULL DEFAULT 0,
        done INTEGER NOT NULL DEFAULT 0,
        unconfirmed INTEGER NOT NULL DEFAULT 0,
        failed INTEGER NOT NULL DEFAULT 0,
        undone INTEGER NOT NULL DEFAULT 0
      );
      ALTER TABLE log_problems ADD COLUMN scope TEXT;`,
    detect: (db) => tableExists(db, 'assistant_plans') && tableExists(db, 'assistant_plan_steps') && tableExists(db, 'assistant_plan_events') && tableExists(db, 'assistant_action_stats') && hasColumn(db, 'log_problems', 'scope'),
  },
  {
    version: 180,
    name: 'user_factor_removed',
    // When a person removed the own last factor that counted (2FA, passkey): the password alone does for strong actions
    // only a waiting time later (services/reauth.js). NULL: never, or reset by another administrator.
    sql: 'ALTER TABLE users ADD COLUMN factor_removed_at TEXT;',
    detect: (db) => hasColumn(db, 'users', 'factor_removed_at'),
  },
  {
    version: 182,
    name: 'assistant_watch',
    // KI-Assistent, step 3 (docs/feature-ki-assistent-beobachten.md, services/assistant/watch/): what GateControl
    // notices by itself, the orders of the administrators, the weekly report. Left out of every backup.
    //   assistant_observations.key         the place, e.g. cert:<host>, gateway:<id>
    //   assistant_observations.wait_since  the condition holds since then and is not ripe yet (also on a closed row: it came back)
    //   assistant_observations.action      the one plan the rule knows for it: { id, params } or { note }
    //   assistant_observations.present     the condition holds (as far as known); absent_since: not seen any more since
    //   assistant_observations.held_level  closed by a person or a plan while it still held: only a higher level opens it again
    //   assistant_observations.check_at    after a finished plan: when to look whether it helped
    //   assistant_watch_events             counted events of the activity log and measurements, 35 days
    //   assistant_watch_memory             rejected suggestions per action and place
    //   assistant_orders.picked            what of a draft the model chose, the person did not say it; tainted: it had read text of others
    //   assistant_experience               per action and trigger, the ground for a later step
    //   assistant_plans.origin             why the server proposed it (text, JSON)
    //   ai_requests.origin                 NULL: the conversation; 'watch' | 'report': the pot of the watching
    sql: `
      CREATE TABLE IF NOT EXISTS assistant_observations (
        id TEXT PRIMARY KEY,
        rule TEXT NOT NULL,
        area TEXT NOT NULL,
        key TEXT NOT NULL,
        state TEXT NOT NULL,
        level INTEGER NOT NULL DEFAULT 1,
        variant TEXT NOT NULL,
        gateway INTEGER,
        params TEXT NOT NULL DEFAULT '{}',
        evidence TEXT NOT NULL DEFAULT '[]',
        facts TEXT,
        names TEXT,
        count INTEGER NOT NULL DEFAULT 1,
        episodes TEXT NOT NULL DEFAULT '[]',
        attached INTEGER NOT NULL DEFAULT 0,
        action TEXT,
        present INTEGER NOT NULL DEFAULT 1,
        first_at INTEGER NOT NULL,
        last_at INTEGER NOT NULL,
        wait_since INTEGER,
        absent_since INTEGER,
        opened_at INTEGER,
        ended_at INTEGER,
        end_code TEXT,
        end_by TEXT,
        held_level INTEGER,
        plan_id TEXT,
        plan_seen TEXT,
        plan_note TEXT,
        plan_tried_at INTEGER,
        check_at INTEGER,
        check_action TEXT,
        check_trigger TEXT,
        ai_state TEXT NOT NULL DEFAULT 'none',
        ai_reason TEXT,
        ai_tries INTEGER NOT NULL DEFAULT 0,
        ai_next_at INTEGER,
        ai_at INTEGER,
        ai_text TEXT,
        ai_sent TEXT,
        notice TEXT,
        notified_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_assistant_observations_key ON assistant_observations(rule, key, first_at);
      CREATE INDEX IF NOT EXISTS idx_assistant_observations_state ON assistant_observations(state, last_at);
      CREATE TABLE IF NOT EXISTS assistant_watch_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        type TEXT NOT NULL,
        key TEXT NOT NULL,
        at INTEGER NOT NULL,
        value REAL
      );
      CREATE INDEX IF NOT EXISTS idx_assistant_watch_events ON assistant_watch_events(type, key, at);
      CREATE TABLE IF NOT EXISTS assistant_watch_mutes (
        rule TEXT NOT NULL,
        key TEXT NOT NULL,
        level INTEGER NOT NULL,
        until INTEGER,
        by_name TEXT,
        at INTEGER NOT NULL,
        PRIMARY KEY (rule, key)
      );
      CREATE TABLE IF NOT EXISTS assistant_watch_memory (
        action TEXT NOT NULL,
        key TEXT NOT NULL,
        rejected INTEGER NOT NULL DEFAULT 0,
        stamp TEXT,
        until INTEGER,
        PRIMARY KEY (action, key)
      );
      CREATE TABLE IF NOT EXISTS assistant_orders (
        id TEXT PRIMARY KEY,
        state TEXT NOT NULL,
        pause TEXT,
        template TEXT NOT NULL,
        params TEXT NOT NULL,
        place TEXT NOT NULL,
        created_by INTEGER,
        created_name TEXT,
        conversation_id TEXT,
        created_at INTEGER NOT NULL,
        checked_at INTEGER,
        next_at INTEGER,
        fired_at INTEGER,
        fired_day TEXT,
        fired_today INTEGER NOT NULL DEFAULT 0,
        count INTEGER NOT NULL DEFAULT 0,
        memory TEXT,
        problem TEXT,
        tainted INTEGER NOT NULL DEFAULT 0,
        picked TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_assistant_orders_state ON assistant_orders(state, created_at);
      CREATE TABLE IF NOT EXISTS assistant_reports (
        id TEXT PRIMARY KEY,
        created_at INTEGER NOT NULL,
        quiet INTEGER NOT NULL DEFAULT 0,
        data TEXT NOT NULL,
        ai_text TEXT
      );
      CREATE TABLE IF NOT EXISTS assistant_experience (
        action TEXT NOT NULL,
        "trigger" TEXT NOT NULL,
        proposed INTEGER NOT NULL DEFAULT 0,
        approved INTEGER NOT NULL DEFAULT 0,
        rejected INTEGER NOT NULL DEFAULT 0,
        expired INTEGER NOT NULL DEFAULT 0,
        withdrawn INTEGER NOT NULL DEFAULT 0,
        done INTEGER NOT NULL DEFAULT 0,
        unconfirmed INTEGER NOT NULL DEFAULT 0,
        failed INTEGER NOT NULL DEFAULT 0,
        undone INTEGER NOT NULL DEFAULT 0,
        helped INTEGER NOT NULL DEFAULT 0,
        not_helped INTEGER NOT NULL DEFAULT 0,
        recent TEXT NOT NULL DEFAULT '',
        PRIMARY KEY (action, "trigger")
      );
      ALTER TABLE assistant_plans ADD COLUMN observation_id TEXT;
      ALTER TABLE assistant_plans ADD COLUMN origin TEXT;
      CREATE INDEX IF NOT EXISTS idx_assistant_plans_observation ON assistant_plans(observation_id);
      ALTER TABLE ai_requests ADD COLUMN origin TEXT;`,
    detect: (db) => ['assistant_observations', 'assistant_watch_events', 'assistant_watch_mutes', 'assistant_watch_memory', 'assistant_orders', 'assistant_reports', 'assistant_experience'].every((t) => tableExists(db, t))
      && hasColumn(db, 'assistant_plans', 'origin') && hasColumn(db, 'ai_requests', 'origin'),
  },
  {
    version: 183,
    name: 'assistant_plans_wait',
    // A plan that waits for the person's step at the computer (docs/feature-ki-assistent-einrichten.md, state waiting_human):
    // until when, whether it was told, and the login it was approved in (only its hash, as request_session).
    sql: `
      ALTER TABLE assistant_plans ADD COLUMN wait_until INTEGER;
      ALTER TABLE assistant_plans ADD COLUMN wait_since INTEGER;
      ALTER TABLE assistant_plans ADD COLUMN wait_told INTEGER;
      ALTER TABLE assistant_plans ADD COLUMN approve_session TEXT;`,
    detect: (db) => ['wait_until', 'wait_since', 'wait_told', 'approve_session'].every((c) => hasColumn(db, 'assistant_plans', c)),
  },
  {
    version: 184,
    name: 'new_device_notice',
    // The notice to a person that a device was set up in their name (services/newDeviceNotice.js): still open for this
    // peer and who set it up (null: nothing to say), and who issued the code or the access it is set up with.
    sql: `
      ALTER TABLE peers ADD COLUMN announce_by INTEGER;
      ALTER TABLE client_enrollment_codes ADD COLUMN issued_by INTEGER;
      ALTER TABLE api_tokens ADD COLUMN issued_by INTEGER;`,
    detect: (db) => hasColumn(db, 'peers', 'announce_by') && hasColumn(db, 'client_enrollment_codes', 'issued_by') && hasColumn(db, 'api_tokens', 'issued_by'),
  },
  {
    version: 185,
    name: 'mcp_access',
    // Access for Claude Code (docs/feature-mcp.md „Tabellen“, services/mcp/): accesses, requests, their steps. An access
    // outlives its computer and its person only as a line of the log (both SET NULL: it does nothing then).
    // mcp_marks: counts, by triggers and only upwards, how often the sign-in of a person or the place and keys of a
    // computer changed — whoever wrote it, and also when it was put back. factor_lost_at: a passkey or 2FA went.
    sql: `
      CREATE TABLE IF NOT EXISTS mcp_accesses (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        owner_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
        peer_id INTEGER REFERENCES peers(id) ON DELETE SET NULL,
        person_basis TEXT NOT NULL,
        computer_basis TEXT NOT NULL,
        account TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 0,
        areas TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        last_used_at INTEGER,
        revoked_at INTEGER
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_mcp_accesses_place ON mcp_accesses(peer_id, account) WHERE revoked_at IS NULL;
      CREATE TABLE IF NOT EXISTS mcp_requests (
        id TEXT PRIMARY KEY,
        access_id INTEGER NOT NULL REFERENCES mcp_accesses(id) ON DELETE CASCADE,
        owner_user_id INTEGER,
        state TEXT NOT NULL,
        stage TEXT NOT NULL,
        digest TEXT NOT NULL,
        content TEXT NOT NULL,
        catalog_version TEXT NOT NULL,
        reason TEXT,
        request_key TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        decided_at INTEGER,
        decided_by INTEGER,
        decided_name TEXT,
        method TEXT,
        via TEXT,
        code TEXT,
        started_at INTEGER,
        ended_at INTEGER,
        UNIQUE (access_id, request_key)
      );
      CREATE INDEX IF NOT EXISTS idx_mcp_requests_state ON mcp_requests(state, created_at);
      CREATE TABLE IF NOT EXISTS mcp_request_steps (
        request_id TEXT NOT NULL REFERENCES mcp_requests(id) ON DELETE CASCADE,
        n INTEGER NOT NULL,
        function TEXT NOT NULL,
        target TEXT NOT NULL,
        effect TEXT NOT NULL,
        params TEXT,
        secret INTEGER NOT NULL DEFAULT 0,
        before TEXT NOT NULL,
        texts TEXT NOT NULL,
        state TEXT NOT NULL DEFAULT 'waiting',
        code TEXT,
        result TEXT,
        PRIMARY KEY (request_id, n)
      );
      CREATE TABLE IF NOT EXISTS mcp_marks (
        kind TEXT NOT NULL,
        ref INTEGER NOT NULL,
        rev INTEGER NOT NULL DEFAULT 0,
        factor_lost_at INTEGER,
        old_email TEXT,
        email_changed_at INTEGER,
        PRIMARY KEY (kind, ref)
      );
      CREATE TABLE IF NOT EXISTS mcp_factors (
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        factor TEXT NOT NULL,
        since INTEGER NOT NULL,
        counts_at INTEGER NOT NULL,
        mail TEXT,
        devices TEXT NOT NULL DEFAULT '[]',
        told_at INTEGER NOT NULL,
        reminded INTEGER NOT NULL DEFAULT 0,
        pressed_at INTEGER,
        blocked INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (user_id, factor)
      );
      CREATE TRIGGER IF NOT EXISTS mcp_mark_user AFTER UPDATE OF role, email, password_hash, enabled, totp_enabled, totp_confirmed_at, totp_secret_enc ON users
        WHEN OLD.role IS NOT NEW.role OR OLD.email IS NOT NEW.email OR OLD.password_hash IS NOT NEW.password_hash OR OLD.enabled IS NOT NEW.enabled OR OLD.totp_enabled IS NOT NEW.totp_enabled OR OLD.totp_confirmed_at IS NOT NEW.totp_confirmed_at OR OLD.totp_secret_enc IS NOT NEW.totp_secret_enc
        BEGIN INSERT INTO mcp_marks (kind, ref, rev, factor_lost_at, old_email, email_changed_at) VALUES ('user', NEW.id, 1, CASE WHEN OLD.totp_enabled = 1 AND (NEW.totp_enabled <> 1 OR OLD.totp_confirmed_at IS NOT NEW.totp_confirmed_at) THEN CAST(strftime('%s','now') AS INTEGER) * 1000 END,
          CASE WHEN OLD.email IS NOT NEW.email AND OLD.email <> '' THEN OLD.email END, CASE WHEN OLD.email IS NOT NEW.email AND OLD.email <> '' THEN CAST(strftime('%s','now') AS INTEGER) * 1000 END)
          ON CONFLICT(kind, ref) DO UPDATE SET rev = rev + 1, factor_lost_at = COALESCE(excluded.factor_lost_at, factor_lost_at),
          old_email = CASE WHEN excluded.old_email IS NULL OR email_changed_at > excluded.email_changed_at - 604800000 THEN old_email ELSE excluded.old_email END,
          email_changed_at = CASE WHEN excluded.old_email IS NULL OR email_changed_at > excluded.email_changed_at - 604800000 THEN email_changed_at ELSE excluded.email_changed_at END; END;
      CREATE TRIGGER IF NOT EXISTS mcp_mark_passkey_new AFTER INSERT ON admin_passkeys
        BEGIN INSERT INTO mcp_marks (kind, ref, rev, factor_lost_at) VALUES ('user', NEW.user_id, 1, NULL) ON CONFLICT(kind, ref) DO UPDATE SET rev = rev + 1, factor_lost_at = COALESCE(excluded.factor_lost_at, factor_lost_at); END;
      CREATE TRIGGER IF NOT EXISTS mcp_mark_passkey_gone AFTER DELETE ON admin_passkeys
        BEGIN INSERT INTO mcp_marks (kind, ref, rev, factor_lost_at) VALUES ('user', OLD.user_id, 1, CAST(strftime('%s','now') AS INTEGER) * 1000) ON CONFLICT(kind, ref) DO UPDATE SET rev = rev + 1, factor_lost_at = COALESCE(excluded.factor_lost_at, factor_lost_at); END;
      CREATE TRIGGER IF NOT EXISTS mcp_mark_peer AFTER UPDATE OF allowed_ips, user_id, public_key ON peers
        WHEN OLD.allowed_ips IS NOT NEW.allowed_ips OR OLD.user_id IS NOT NEW.user_id OR OLD.public_key IS NOT NEW.public_key
        BEGIN INSERT INTO mcp_marks (kind, ref, rev, factor_lost_at) VALUES ('peer', NEW.id, 1, NULL) ON CONFLICT(kind, ref) DO UPDATE SET rev = rev + 1, factor_lost_at = COALESCE(excluded.factor_lost_at, factor_lost_at); END;
      CREATE TRIGGER IF NOT EXISTS mcp_mark_token_new AFTER INSERT ON api_tokens
        WHEN NEW.peer_id IS NOT NULL
        BEGIN INSERT INTO mcp_marks (kind, ref, rev, factor_lost_at) VALUES ('peer', NEW.peer_id, 1, NULL) ON CONFLICT(kind, ref) DO UPDATE SET rev = rev + 1, factor_lost_at = COALESCE(excluded.factor_lost_at, factor_lost_at); END;
      CREATE TRIGGER IF NOT EXISTS mcp_mark_token_gone AFTER DELETE ON api_tokens
        WHEN OLD.peer_id IS NOT NULL
        BEGIN INSERT INTO mcp_marks (kind, ref, rev, factor_lost_at) VALUES ('peer', OLD.peer_id, 1, NULL) ON CONFLICT(kind, ref) DO UPDATE SET rev = rev + 1, factor_lost_at = COALESCE(excluded.factor_lost_at, factor_lost_at); END;
      CREATE TRIGGER IF NOT EXISTS mcp_mark_token_from AFTER UPDATE OF peer_id, user_id, token_hash, device_role, machine_fingerprint, machine_binding_enabled ON api_tokens
        WHEN OLD.peer_id IS NOT NULL AND (OLD.peer_id IS NOT NEW.peer_id OR OLD.user_id IS NOT NEW.user_id OR OLD.token_hash IS NOT NEW.token_hash OR OLD.device_role IS NOT NEW.device_role
          OR (OLD.machine_fingerprint IS NOT NULL AND OLD.machine_fingerprint IS NOT NEW.machine_fingerprint) OR (OLD.machine_binding_enabled = 1 AND NEW.machine_binding_enabled IS NOT 1))
        BEGIN INSERT INTO mcp_marks (kind, ref, rev, factor_lost_at) VALUES ('peer', OLD.peer_id, 1, NULL) ON CONFLICT(kind, ref) DO UPDATE SET rev = rev + 1, factor_lost_at = COALESCE(excluded.factor_lost_at, factor_lost_at); END;
      CREATE TRIGGER IF NOT EXISTS mcp_mark_token_to AFTER UPDATE OF peer_id ON api_tokens
        WHEN NEW.peer_id IS NOT NULL AND OLD.peer_id IS NOT NEW.peer_id
        BEGIN INSERT INTO mcp_marks (kind, ref, rev, factor_lost_at) VALUES ('peer', NEW.peer_id, 1, NULL) ON CONFLICT(kind, ref) DO UPDATE SET rev = rev + 1, factor_lost_at = COALESCE(excluded.factor_lost_at, factor_lost_at); END;`,
    detect: (db) => ['mcp_accesses', 'mcp_requests', 'mcp_request_steps', 'mcp_marks', 'mcp_factors'].every((t) => tableExists(db, t)),
  },
  {
    version: 186,
    name: 'mcp_way_in',
    // The way in for Claude Code (docs/feature-mcp.md „Eingang“): the short-lived keys the agent of a computer gets
    // (only their hash), how often an access looked something up, per hour and function, never what it saw, and which
    // computers have an agent that knows Claude Code.
    sql: `
      CREATE TABLE IF NOT EXISTS mcp_tokens (
        hash TEXT PRIMARY KEY,
        access_id INTEGER NOT NULL REFERENCES mcp_accesses(id) ON DELETE CASCADE,
        expires_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS mcp_reads (
        access_id INTEGER NOT NULL REFERENCES mcp_accesses(id) ON DELETE CASCADE,
        hour INTEGER NOT NULL,
        function TEXT NOT NULL,
        n INTEGER NOT NULL DEFAULT 0,
        first_at INTEGER NOT NULL,
        PRIMARY KEY (access_id, hour, function)
      );
      CREATE TABLE IF NOT EXISTS mcp_agents (
        peer_id INTEGER PRIMARY KEY REFERENCES peers(id) ON DELETE CASCADE,
        seen_at INTEGER NOT NULL
      );`,
    detect: (db) => ['mcp_tokens', 'mcp_reads', 'mcp_agents'].every((t) => tableExists(db, t)),
  },
  {
    version: 187,
    name: 'mcp_undo',
    // Taking back what Claude Code changed (docs/feature-mcp.md „Rückgängig“): how the place was after a step, the step
    // that leads back, which request takes back which, and whether the person began it.
    sql: `
      ALTER TABLE mcp_requests ADD COLUMN undo_of TEXT;
      ALTER TABLE mcp_requests ADD COLUMN by_person INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE mcp_request_steps ADD COLUMN after TEXT;
      ALTER TABLE mcp_request_steps ADD COLUMN undo TEXT;`,
    detect: (db) => hasColumn(db, 'mcp_requests', 'by_person') && hasColumn(db, 'mcp_request_steps', 'undo'),
  },
  {
    version: 188,
    name: 'mcp_web',
    // Claude Code makes web addresses (docs/feature-mcp.md „Nur im VPN, für diesen Rechner“) and works alone within limits:
    // the domain of an access, what „alone“ was confirmed for, the brake, the addresses it made with their end.
    sql: `
      ALTER TABLE mcp_accesses ADD COLUMN web_domain TEXT;
      ALTER TABLE mcp_accesses ADD COLUMN alone TEXT;
      ALTER TABLE mcp_accesses ADD COLUMN brake_at INTEGER;
      ALTER TABLE mcp_accesses ADD COLUMN brake_from INTEGER;
      ALTER TABLE mcp_requests ADD COLUMN replaced_by TEXT;
      UPDATE mcp_accesses SET alone = '{"devices":["peers.rename@1"]}' WHERE json_valid(areas) AND json_extract(areas, '$.devices') = 'alone';
      CREATE TABLE IF NOT EXISTS mcp_actions (
        access_id INTEGER NOT NULL REFERENCES mcp_accesses(id) ON DELETE CASCADE,
        user_id INTEGER NOT NULL,
        at INTEGER NOT NULL,
        kind TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_mcp_actions ON mcp_actions(access_id, kind, at);
      CREATE TABLE IF NOT EXISTS mcp_web (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        access_id INTEGER REFERENCES mcp_accesses(id) ON DELETE SET NULL,
        route_id INTEGER,
        domain TEXT NOT NULL,
        target_ip TEXT NOT NULL,
        port INTEGER NOT NULL,
        https INTEGER NOT NULL DEFAULT 0,
        internet INTEGER NOT NULL DEFAULT 0,
        login INTEGER NOT NULL DEFAULT 0,
        listed INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        ends_at INTEGER,
        closed_at INTEGER,
        ref TEXT NOT NULL DEFAULT '',
        sum TEXT
      );
      -- at the route itself, so that a backup and the copy before a migration keep it: who made it, when, until when
      ALTER TABLE routes ADD COLUMN claude_ref TEXT;
      ALTER TABLE routes ADD COLUMN claude_from INTEGER;
      ALTER TABLE routes ADD COLUMN claude_until INTEGER;`,
    detect: (db) => hasColumn(db, 'mcp_accesses', 'web_domain') && hasColumn(db, 'routes', 'claude_until') && ['mcp_actions', 'mcp_web'].every((t) => tableExists(db, t)),
  },
  {
    version: 189,
    name: 'net_trials',
    // A network change on trial (docs/feature-net-trial.md): what was there before (JSON), written down before anything
    // changes. started_at by the clock on the wall, up since the machine started (boot). fetched: devices whose app got the new state.
    sql: `
      CREATE TABLE IF NOT EXISTS net_trials (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        place TEXT NOT NULL,
        state TEXT NOT NULL,
        code TEXT,
        user_id INTEGER NOT NULL,
        source TEXT NOT NULL,
        before TEXT NOT NULL,
        after TEXT,
        started_at INTEGER NOT NULL,
        up INTEGER NOT NULL,
        boot TEXT,
        fetched TEXT,
        ended_at INTEGER
      );`,
    detect: (db) => tableExists(db, 'net_trials'),
  },
  {
    version: 190,
    name: 'monitoring_behind_gateways_anew',
    // Uptime of routes behind a gateway was looked at on this server itself: what stands there is about nothing. Unknown until
    // the next round, so that nobody is told that something came back that never was away.
    sql: `
      UPDATE routes SET monitoring_status = NULL, monitoring_last_change = NULL, monitoring_response_time = NULL WHERE target_kind = 'gateway';`,
  },
  {
    version: 191,
    name: 'device_access',
    // A device and the access of its app belong together (docs/feature-device-access.md). off_reason: 'access', its access
    // ended (on again when it is set up anew), 'account', the account of its person is disabled (on again with it),
    // 'directory', switched off by a directory sync (on again with it, also those from before), else by hand.
    // new_keys: before it is on again it gets new ones. token_id: the app that opened a web address; without its access, or with
    // the device off, the session does not count — those from before do not say which app it was: the apps open the address anew.
    sql: `
      ALTER TABLE peers ADD COLUMN off_reason TEXT;
      ALTER TABLE peers ADD COLUMN new_keys INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE route_auth_sessions ADD COLUMN token_id INTEGER;
      UPDATE peers SET off_reason = 'directory' WHERE enabled = 0 AND id IN (
        SELECT j.value FROM directory_links l, json_each(CASE WHEN json_valid(l.disabled_peer_ids) THEN l.disabled_peer_ids ELSE '[]' END) j);
      DELETE FROM route_auth_sessions WHERE email LIKE 'app:%';`,
    detect: (db) => hasColumn(db, 'peers', 'off_reason') && hasColumn(db, 'peers', 'new_keys') && hasColumn(db, 'route_auth_sessions', 'token_id'),
  },
  {
    version: 192,
    name: 'route_list_off',
    // An access list that is on and holds no device lets nobody in from now on (services/emptyLists.js). One case was a described
    // state: people or groups entered, their devices not let through, no device ticked — the list kept nobody out, people only
    // decide who sees and opens the address. There the list is switched off: the same as before, and the administrators are asked
    // to look at it. Also run for older backups (only: the ids it may touch).
    sql: "INSERT OR IGNORE INTO settings (key, value) VALUES ('route_list_off', '[]');",
    run(db, only = null) {
      const people = (json) => { try { const v = JSON.parse(json || '[]'); return Array.isArray(v) && v.length > 0; } catch { return false; } };
      const rows = db.prepare(`SELECT r.id, r.user_ids, EXISTS (SELECT 1 FROM route_group_acl g WHERE g.route_id = r.id) AS groups FROM routes r
        WHERE r.acl_enabled = 1 AND r.acl_people = 0 AND r.route_type <> 'l4' AND NOT EXISTS (SELECT 1 FROM route_peer_acl a WHERE a.route_id = r.id)`).all()
        .filter((r) => (r.groups || people(r.user_ids)) && (!only || only.has(r.id)));
      for (const r of rows) db.prepare('UPDATE routes SET acl_enabled = 0 WHERE id = ?').run(r.id);
      db.prepare("UPDATE settings SET value = ? WHERE key = 'route_list_off'").run(JSON.stringify(rows.map((r) => r.id)));
    },
  },
  {
    version: 193,
    name: 'device_grants',
    // What a device may reach does not go to another person with it (services/deviceGrants.js). last_user_id: the person it was
    // with last; from before only the present one is known, 0: nobody knows.
    sql: `
      ALTER TABLE peers ADD COLUMN last_user_id INTEGER;
      UPDATE peers SET last_user_id = COALESCE((SELECT id FROM users WHERE id = peers.user_id AND system_account IS NULL), 0);`,
    detect: (db) => hasColumn(db, 'peers', 'last_user_id'),
  },
  {
    version: 194,
    name: 'plugin_action_runs',
    // Quick actions one plugin ran through another whose result comes later (services/plugins/actionResults.js): open until the
    // result was handed over, two hours at most. Times in milliseconds. In no backup.
    sql: `
      CREATE TABLE IF NOT EXISTS plugin_action_runs (
        run_id TEXT PRIMARY KEY,
        caller TEXT NOT NULL,
        target TEXT NOT NULL,
        action TEXT NOT NULL,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        interactive INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        result TEXT,
        message TEXT,
        reported_at INTEGER,
        tries INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS idx_plugin_action_runs_pair ON plugin_action_runs(caller, target);`,
    detect: (db) => tableExists(db, 'plugin_action_runs'),
  },
  {
    version: 195,
    name: 'client_service_keys',
    // The narrow key of the VPN service on a Windows PC (services/serviceKeys.js), beside the access of its app: one in use,
    // and at most one new that was not used yet. Only the hash, times in milliseconds. In no backup.
    sql: `
      CREATE TABLE IF NOT EXISTS client_service_keys (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        token_id INTEGER NOT NULL REFERENCES api_tokens(id) ON DELETE CASCADE,
        key_hash TEXT NOT NULL UNIQUE,
        created_at INTEGER NOT NULL,
        first_used_at INTEGER,
        last_used_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_client_service_keys_token ON client_service_keys(token_id);`,
    detect: (db) => tableExists(db, 'client_service_keys'),
  },
  {
    version: 196,
    name: 'mcp_grants',
    // What Claude Code may for a while (docs/feature-mcp.md „Persönliches“, „Zugriff auf Zeit“): one kind of what is personal
    // ('activity', …) or 'full'. Over from ends_at on, and earlier. backup: the file made before, kept a week longer.
    // minutes of a request: how long the person said; grant_id: it ran during this access for a while. mcp_device_since: from when on a device is with its person at its
    // address; what was before may be somebody else's. mcp_freed_names: names of addresses that are free again (until one
    // has the name once more), none that Claude had made. missing: what the backup does not hold and the person agreed to. In no backup and in no copy.
    sql: `
      CREATE TABLE IF NOT EXISTS mcp_grants (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        access_id INTEGER NOT NULL REFERENCES mcp_accesses(id) ON DELETE CASCADE,
        user_id INTEGER NOT NULL,
        kind TEXT NOT NULL,
        minutes INTEGER NOT NULL,
        started_at INTEGER NOT NULL,
        ends_at INTEGER NOT NULL,
        ended_at INTEGER,
        reason TEXT,
        told_at INTEGER,
        backup TEXT,
        backup_at INTEGER,
        missing TEXT
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_mcp_grants_live ON mcp_grants(access_id, kind) WHERE ended_at IS NULL;
      ALTER TABLE mcp_requests ADD COLUMN minutes INTEGER;
      ALTER TABLE mcp_requests ADD COLUMN grant_id INTEGER;
      CREATE TABLE IF NOT EXISTS mcp_device_since (peer_id INTEGER PRIMARY KEY, since INTEGER NOT NULL);
      INSERT OR IGNORE INTO mcp_device_since (peer_id, since) SELECT id, CAST(strftime('%s','now') AS INTEGER) * 1000 FROM peers;
      CREATE TABLE IF NOT EXISTS mcp_freed_names (name TEXT PRIMARY KEY, at INTEGER NOT NULL);
      CREATE TRIGGER IF NOT EXISTS mcp_freed_gone AFTER DELETE ON routes WHEN OLD.domain IS NOT NULL AND OLD.claude_ref IS NULL
        BEGIN INSERT INTO mcp_freed_names (name, at) VALUES (lower(OLD.domain), CAST(strftime('%s','now') AS INTEGER) * 1000) ON CONFLICT(name) DO UPDATE SET at = excluded.at; END;
      CREATE TRIGGER IF NOT EXISTS mcp_freed_moved AFTER UPDATE OF domain ON routes WHEN OLD.domain IS NOT NULL AND OLD.claude_ref IS NULL AND OLD.domain IS NOT NEW.domain
        BEGIN INSERT INTO mcp_freed_names (name, at) VALUES (lower(OLD.domain), CAST(strftime('%s','now') AS INTEGER) * 1000) ON CONFLICT(name) DO UPDATE SET at = excluded.at; DELETE FROM mcp_freed_names WHERE name = lower(NEW.domain); END;
      CREATE TRIGGER IF NOT EXISTS mcp_freed_taken AFTER INSERT ON routes WHEN NEW.domain IS NOT NULL
        BEGIN DELETE FROM mcp_freed_names WHERE name = lower(NEW.domain); END;
      CREATE TRIGGER IF NOT EXISTS mcp_freed_alias AFTER UPDATE OF aliases ON service_bundles WHEN OLD.aliases IS NOT NEW.aliases
        BEGIN INSERT INTO mcp_freed_names (name, at) SELECT 'alias:' || lower(value), CAST(strftime('%s','now') AS INTEGER) * 1000 FROM json_each(CASE WHEN json_valid(OLD.aliases) THEN OLD.aliases ELSE '[]' END) WHERE type = 'text' ON CONFLICT(name) DO UPDATE SET at = excluded.at; DELETE FROM mcp_freed_names WHERE name IN (SELECT 'alias:' || lower(value) FROM json_each(CASE WHEN json_valid(NEW.aliases) THEN NEW.aliases ELSE '[]' END) WHERE type = 'text'); END;
      CREATE TRIGGER IF NOT EXISTS mcp_freed_alias_gone AFTER DELETE ON service_bundles WHEN OLD.aliases IS NOT NULL
        BEGIN INSERT INTO mcp_freed_names (name, at) SELECT 'alias:' || lower(value), CAST(strftime('%s','now') AS INTEGER) * 1000 FROM json_each(CASE WHEN json_valid(OLD.aliases) THEN OLD.aliases ELSE '[]' END) WHERE type = 'text' ON CONFLICT(name) DO UPDATE SET at = excluded.at; END;
      CREATE TRIGGER IF NOT EXISTS mcp_freed_alias_taken AFTER INSERT ON service_bundles WHEN NEW.aliases IS NOT NULL
        BEGIN DELETE FROM mcp_freed_names WHERE name IN (SELECT 'alias:' || lower(value) FROM json_each(CASE WHEN json_valid(NEW.aliases) THEN NEW.aliases ELSE '[]' END) WHERE type = 'text'); END;
      CREATE TRIGGER IF NOT EXISTS mcp_since_new AFTER INSERT ON peers
        BEGIN INSERT INTO mcp_device_since (peer_id, since) VALUES (NEW.id, CAST(strftime('%s','now') AS INTEGER) * 1000) ON CONFLICT(peer_id) DO UPDATE SET since = excluded.since; END;
      CREATE TRIGGER IF NOT EXISTS mcp_since_moved AFTER UPDATE OF user_id, allowed_ips ON peers
        WHEN OLD.user_id IS NOT NEW.user_id OR OLD.allowed_ips IS NOT NEW.allowed_ips
        BEGIN INSERT INTO mcp_device_since (peer_id, since) VALUES (NEW.id, CAST(strftime('%s','now') AS INTEGER) * 1000) ON CONFLICT(peer_id) DO UPDATE SET since = excluded.since; END;
      CREATE TRIGGER IF NOT EXISTS mcp_since_gone AFTER DELETE ON peers
        BEGIN DELETE FROM mcp_device_since WHERE peer_id = OLD.id; END;`,
    detect: (db) => tableExists(db, 'mcp_grants') && tableExists(db, 'mcp_device_since') && tableExists(db, 'mcp_freed_names') && hasColumn(db, 'mcp_requests', 'grant_id'),
  },
  {
    version: 197,
    name: 'mcp_maintenance_off',
    // Claude Code may start backups and updates (docs/feature-mcp.md „Sicherung und Updates (F7)“): for an access from before only
    // once its person has switched it on. Until now the area had nothing in it.
    sql: `UPDATE mcp_accesses SET areas = json_set(areas, '$.maintenance', 'off') WHERE json_valid(areas) AND json_type(areas) = 'object';`,
    detect: () => false,
  },
  {
    version: 202,
    name: 'mcp_on_server',
    // Claude Code on the computer GateControl runs on (services/mcp/onServer.js)
    sql: `ALTER TABLE mcp_accesses ADD COLUMN on_server INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE mcp_accesses ADD COLUMN server_seen INTEGER;`,
    detect: (db) => hasColumn(db, 'mcp_accesses', 'server_seen'),
  },
  {
    version: 201,
    name: 'plugin_media_areas_found',
    // Files GateControl does not know in the folder of an area on a storage target (services/plugins/mediaFound.js). Areas from before: 0,
    // never asked.
    sql: `ALTER TABLE plugin_media_areas ADD COLUMN look INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE plugin_media_areas ADD COLUMN look_at TEXT;
      ALTER TABLE plugin_media_areas ADD COLUMN found TEXT;
      ALTER TABLE plugin_media_areas ADD COLUMN aside TEXT;
      ALTER TABLE plugin_media_areas ADD COLUMN origin_ok INTEGER NOT NULL DEFAULT 1;`,
    detect: (db) => hasColumn(db, 'plugin_media_areas', 'origin_ok'),
  },
  {
    version: 198,
    name: 'mcp_cloud_access',
    // An access without a computer: Claude in the cloud (docs/feature-mcp-cloud.md, services/mcp/). passkey_id: the one passkey
    // that confirms for it; expires_at: it ends by itself. One at a time per person. There is no way to make one yet.
    sql: `
      ALTER TABLE mcp_accesses ADD COLUMN kind TEXT NOT NULL DEFAULT 'computer';
      ALTER TABLE mcp_accesses ADD COLUMN passkey_id INTEGER;
      ALTER TABLE mcp_accesses ADD COLUMN expires_at INTEGER;
      CREATE UNIQUE INDEX IF NOT EXISTS idx_mcp_accesses_cloud ON mcp_accesses(owner_user_id) WHERE kind = 'cloud' AND revoked_at IS NULL;`,
    detect: (db) => hasColumn(db, 'mcp_accesses', 'kind') && hasColumn(db, 'mcp_accesses', 'expires_at'),
  },
  {
    version: 199,
    name: 'mcp_cloud_sees',
    // What an access without a computer may look up, by section (services/mcp/cloud.js). Empty: nothing.
    sql: 'ALTER TABLE mcp_accesses ADD COLUMN sees TEXT;',
    detect: (db) => hasColumn(db, 'mcp_accesses', 'sees'),
  },
  {
    version: 200,
    name: 'mcp_cloud_sign_in',
    // How Claude in the cloud gets in (services/mcp/cloudSignIn.js): the one row of the door (its own name, switched on when),
    // the address of a person while she lets Claude in, codes and pairs of keys, of both only the hash. In no backup.
    sql: `
      CREATE TABLE IF NOT EXISTS mcp_cloud (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        domain TEXT NOT NULL,
        on_at INTEGER
      );
      CREATE TABLE IF NOT EXISTS mcp_cloud_links (
        user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
        path TEXT NOT NULL UNIQUE,
        passkey_id INTEGER NOT NULL,
        until INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS mcp_cloud_codes (
        hash TEXT PRIMARY KEY,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        path TEXT NOT NULL,
        passkey_id INTEGER NOT NULL,
        person_basis TEXT NOT NULL,
        sees TEXT NOT NULL,
        areas TEXT NOT NULL DEFAULT '{}',
        challenge TEXT NOT NULL,
        made_at INTEGER NOT NULL,
        used_at INTEGER,
        access_id INTEGER REFERENCES mcp_accesses(id) ON DELETE CASCADE
      );
      CREATE TABLE IF NOT EXISTS mcp_cloud_tokens (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        access_id INTEGER NOT NULL REFERENCES mcp_accesses(id) ON DELETE CASCADE,
        prev INTEGER,
        access_hash TEXT NOT NULL UNIQUE,
        refresh_hash TEXT NOT NULL UNIQUE,
        issued_at INTEGER NOT NULL,
        access_until INTEGER NOT NULL,
        refresh_until INTEGER NOT NULL,
        seen_at INTEGER,
        spent_at INTEGER,
        salt TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_mcp_cloud_tokens_prev ON mcp_cloud_tokens(prev);
      ALTER TABLE mcp_accesses ADD COLUMN cloud_path TEXT;`,
    detect: (db) => hasColumn(db, 'mcp_accesses', 'cloud_path') && ['mcp_cloud', 'mcp_cloud_links', 'mcp_cloud_codes', 'mcp_cloud_tokens'].every((t) => tableExists(db, t)),
  },
  {
    version: 203,
    name: 'dns_grants',
    // „Diese Seite eine Stunde erlauben“ (services/vpnDnsPages.js): one domain opened for one device for a while. Only what runs:
    // a row is removed when it ends. user_id is the person of the device when it was opened — another person's device, no grant.
    sql: `
      CREATE TABLE IF NOT EXISTS dns_grants (
        id          INTEGER PRIMARY KEY AUTOINCREMENT,
        peer_id     INTEGER NOT NULL REFERENCES peers(id) ON DELETE CASCADE,
        user_id     INTEGER REFERENCES users(id) ON DELETE CASCADE,
        domain      TEXT NOT NULL,
        from_at     INTEGER NOT NULL,
        until_at    INTEGER NOT NULL,
        over_deny   INTEGER NOT NULL DEFAULT 0,
        over_danger INTEGER NOT NULL DEFAULT 0,
        by_user_id  INTEGER,
        by_name     TEXT,
        plugin_id   TEXT,
        UNIQUE (peer_id, domain)
      );`,
    detect: (db) => tableExists(db, 'dns_grants'),
  },
  {
    version: 204,
    name: 'plugin_media_gone_parked',
    // the name an old copy has while it is looked whether the file is at its new place (services/plugins/mediaAreas.js removeOld)
    sql: 'ALTER TABLE plugin_media_gone ADD COLUMN parked TEXT;',
    detect: (db) => hasColumn(db, 'plugin_media_gone', 'parked'),
  },
  {
    version: 205,
    name: 'plugin_media_check',
    // is what an area keeps at its storage target really there (services/plugins/mediaCheck.js)
    sql: `ALTER TABLE plugin_media ADD COLUMN lost_at TEXT;
      ALTER TABLE plugin_media_areas ADD COLUMN checked_at TEXT;
      ALTER TABLE plugin_media_areas ADD COLUMN check_result TEXT;
      ALTER TABLE plugin_media_areas ADD COLUMN check_retry TEXT;`,
    detect: (db) => hasColumn(db, 'plugin_media_areas', 'check_retry'),
  },
  {
    version: 206,
    name: 'plugin_media_lost',
    // names of files that went with a storage target, for whoever they belonged to (services/plugins/mediaCheck.js keepName)
    sql: `CREATE TABLE IF NOT EXISTS plugin_media_lost (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        plugin TEXT NOT NULL,
        path TEXT,
        version_at TEXT,
        bytes INTEGER NOT NULL DEFAULT 0,
        at TEXT NOT NULL,
        told INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS idx_plugin_media_lost_user ON plugin_media_lost(user_id);`,
    detect: (db) => tableExists(db, 'plugin_media_lost'),
  },
  {
    version: 207,
    name: 'home_pages',
    // „Diese Seite eine Stunde erlauben“ at home without the VPN (services/homePages.js). home_page_grants: one domain opened for
    // one device of a home network, only what runs. home_device_requests: "this device is mine", until an administrator decides.
    sql: `
      CREATE TABLE IF NOT EXISTS home_page_grants (
        id          INTEGER PRIMARY KEY AUTOINCREMENT,
        peer_id     INTEGER NOT NULL REFERENCES peers(id) ON DELETE CASCADE,
        mac         TEXT NOT NULL,
        user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        domain      TEXT NOT NULL,
        from_at     INTEGER NOT NULL,
        until_at    INTEGER NOT NULL,
        over_deny   INTEGER NOT NULL DEFAULT 0,
        over_danger INTEGER NOT NULL DEFAULT 0,
        by_user_id  INTEGER,
        by_name     TEXT,
        plugin_id   TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_home_page_grants_mac ON home_page_grants(mac);
      CREATE TABLE IF NOT EXISTS home_device_requests (
        id          INTEGER PRIMARY KEY AUTOINCREMENT,
        peer_id     INTEGER NOT NULL REFERENCES peers(id) ON DELETE CASCADE,
        mac         TEXT NOT NULL,
        user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        state       TEXT NOT NULL DEFAULT 'open',
        created_at  INTEGER NOT NULL,
        decided_at  INTEGER,
        decided_by  INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_home_device_requests_state ON home_device_requests(state, mac);`,
    detect: (db) => tableExists(db, 'home_page_grants') && tableExists(db, 'home_device_requests'),
  },
];

module.exports = { migrations };
