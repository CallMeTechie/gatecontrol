'use strict';

// The person whose sign-in changed gets a message of their own (apps, portal inbox): 2FA switched on / off / reset,
// passkey added / removed, new recovery codes. Administrators get the notification row „login_factor“
// (services/notifications.js) through the activity log — so they are not told twice here. Never throws.

const logger = require('../utils/logger');

const TYPES = new Set(['user_2fa_enabled', 'user_2fa_disabled', 'user_2fa_reset', 'user_2fa_recovery_regenerated', 'passkey_added', 'passkey_removed']);

function tellPerson(userId, type) {
  if (!TYPES.has(type)) return;
  // whoever has an access for Claude Code hears what the new factor means there, and can say „that was not me“
  if (type === 'passkey_added' || type === 'user_2fa_enabled') {
    try { require('./mcp/factors').added(userId, type === 'passkey_added' ? 'passkey' : 'totp'); } catch (err) { logger.warn({ err: err.message, type }, 'new factor: person not told'); }
  }
  try {
    const u = require('../db/connection').getDb().prepare('SELECT role, enabled FROM users WHERE id = ?').get(userId);
    if (!u || u.enabled !== 1 || u.role === 'admin') return;
    const text = require('./notify/text');
    const lang = text.userLang(userId) || text.serverLang();
    require('./notify/hub').publish({
      eventId: 'login_factor_owner', eventType: type, topic: 'admin_notice', source: 'system', priority: 'high',
      title: text.t(lang, `push.type.${type}`), body: text.t(lang, 'push.login_factor.owner_body'),
      data: { route: 'inbox' }, collapseKey: null, ttlS: 7 * 86400, target: { type: 'users', ids: [userId] },
    }, { rule: null, route: { users: [userId] } });
  } catch (err) { logger.debug({ err: err.message, type }, 'sign-in change: person not told'); }
}

module.exports = { tellPerson };
