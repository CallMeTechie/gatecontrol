'use strict';

// A device was set up in a person's name: the person is told, once, when the device is really there — it took its
// setup code, registered itself with its access, or (a WireGuard configuration, the iPhone way) had its first handshake.
//
// peers.announce_by says that the notice is still open: null nothing to say, else who set the device up (0: an
// administrator, not known who). Every new device gets it (peers.create), the one who tells takes it away in the same
// step, so nobody is told twice. Devices from before the update and out of a backup have none (backup.js).
//
// The device it is about gets no push: whoever holds it could read the notice away. The person always finds it in the
// portal, also without another device. An own device is told the same way, without a sound: with a stolen password somebody
// could set one up by the sign-in in the app. („info“, not `silent`: that one shows nothing on Windows.) A device of the
// household belongs to nobody: no notice. Who set it up is not named — the portal does not show people who administers the server.

const { getDb } = require('../db/connection');
const logger = require('../utils/logger');

const EVENT = 'device_new_owner';
const TYPE = 'device_added';
const NAME_MAX = 60;

/** The open notice of a device, taken: whoever gets it has to tell. → announce_by | null */
function take(peerId) {
  const db = getDb();
  return db.transaction(() => {
    const p = db.prepare('SELECT announce_by FROM peers WHERE id = ?').get(peerId);
    if (!p || p.announce_by == null) return null;
    db.prepare('UPDATE peers SET announce_by = NULL WHERE id = ?').run(peerId);
    return p.announce_by;
  })();
}

/** The device is there. tokenId: its access, when it has one. Never throws. → id of the notice | null */
function arrived(peerId, { tokenId = null } = {}) {
  try {
    const by = take(peerId);
    if (by == null) return null;
    const db = getDb();
    const peer = db.prepare('SELECT id, name, user_id, peer_type FROM peers WHERE id = ?').get(peerId);
    const token = db.prepare(`SELECT id, name, user_id FROM api_tokens WHERE ${tokenId != null ? 'id' : 'peer_id'} = ? ORDER BY id DESC LIMIT 1`).get(tokenId != null ? tokenId : peerId);
    const owner = token && token.user_id != null ? token.user_id : peer.user_id;
    if (owner == null || (peer.peer_type && peer.peer_type !== 'regular')) return null;
    const user = db.prepare('SELECT enabled, system_account FROM users WHERE id = ?').get(owner);
    if (!user || user.enabled !== 1 || user.system_account) return null;
    return tell(owner, { peer, token, own: by === owner });
  } catch (err) {
    logger.warn({ err: err.message, peerId }, 'new device: person not told');
    return null;
  }
}

function tell(owner, { peer, token, own }) {
  const hub = require('./notify/hub');
  const text = require('./notify/text');
  const lang = text.userLang(owner) || text.serverLang();
  const prefix = require('./clientEnrollment').TOKEN_NAME_PREFIX;
  // the name somebody chose, else the device's own
  const chosen = token && !token.name.startsWith(prefix) ? token.name : peer.name;
  const vars = { name: require('./notify/sanitize').line(chosen, NAME_MAX), when: hub.fmtWhen(Date.now(), lang) };
  const devices = require('./notify/router').devicesOfUsers([owner])
    .filter((d) => d.peer_id !== peer.id && !(token && d.token_id === token.id)).map((d) => d.token_id);
  const body = `${text.t(lang, own ? 'push.new_device.own' : 'push.new_device.by_admin', vars)} ${text.t(lang, own ? 'push.new_device.own_help' : (token ? 'push.new_device.help_portal' : 'push.new_device.help'))}`;
  const r = hub.publish({
    eventId: EVENT, eventType: TYPE, topic: 'admin_notice', source: 'system', priority: own ? 'info' : 'normal',
    title: text.t(lang, own ? 'push.new_device.title_own' : 'push.new_device.title'), body,
    data: { route: 'inbox' }, collapseKey: null, ttlS: 7 * 86400, target: { type: 'users', ids: [owner] },
  }, { rule: null, route: { tokenIds: devices } });
  require('./notify/store').addPortal(r.id, owner);
  return r.id;
}

module.exports = { arrived };
