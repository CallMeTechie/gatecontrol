'use strict';

// What does not come back from a backup. Nothing is missing silently: where something important would be missing (who may do what, what
// is blocked, a table that is not emptied), the restore stops and everything stays as it was. The rest is named in the result.
//
//   const parts = collector()
//   parts.must(what, err, name)   throws { code: 'part', part, name }
//   parts.lost(what, err, name)   noted
//   parts.skip(what)             → (err, name) => parts.lost(what, err, name)
//   parts.empty(what, run)        runs a DELETE; a table that is not there yet is none
//   parts.list()                  → [{ what, names: [..], count }]
//
// For every kind there is a word: st.bk.part.<what> (tests/backup_parts.test.js).

const logger = require('../utils/logger');

const MUST = ['clear', 'groups', 'group_members', 'directories', 'directory_links', 'api_tokens', 'gateway_meta', 'ip_blocks', 'storage_targets'];
const LOST = ['group_invites', 'directory_conflicts', 'user_avatars', 'user_phones', 'user_emails', 'user_places', 'tags', 'service_bundles', 'rdp_routes', 'gateway_locations', 'route_guard_acks', 'scan_exceptions', 'ai', 'remote_vault',
  'remote_host_keys', 'core_key_lines', 'settings', 'offsite', 'plugins', 'bridges', 'users', 'peer_owner', 'route_auth', 'route_peer_acl', 'route_group_acl', 'builtin', 'user_profile', 'domain_gateway', 'home'];

function collector() {
  const lost = new Map();
  const word = (x) => { const s = ['string', 'number'].includes(typeof x) ? String(x).trim() : ''; return s.length > 60 ? `${s.slice(0, 59)}…` : s; };
  const say = (err) => (err && err.message) || String(err || '');
  return {
    must(what, err, given = null) {
      const name = word(given) || null;
      throw Object.assign(new Error(`backup restore stopped: ${what}${name ? ` "${name}"` : ''}: ${say(err)}`), { code: 'part', part: what, name, cause: err });
    },
    lost(what, err, given = null) {
      const name = word(given) || null;
      logger.warn({ err: say(err), what, name }, 'backup restore: a part did not come back');
      const x = lost.get(what) || { what, names: [], count: 0 };
      x.count += 1;
      if (name && x.names.length < 20 && !x.names.includes(name)) x.names.push(name);
      lost.set(what, x);
    },
    empty(what, run) { try { return run(); } catch (err) { if (/no such table/.test(say(err))) return undefined; return this.must('clear', err, what); } },
    /** For those who leave out rows themselves: what → (reason, name) */
    skip(what) { return (reason, name) => this.lost(what, reason, name); },
    list: () => [...lost.values()],
  };
}

module.exports = { collector, MUST, LOST };
