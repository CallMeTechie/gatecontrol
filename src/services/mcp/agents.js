'use strict';

// Which computers have an agent that can connect Claude Code (docs/feature-mcp.md „Agent und Server“). The agent says so
// with every call: `X-Client-Features: mcp`. Without it the page tells the person to update instead of waiting for ever.
// Nothing is allowed or refused because of it.

const { getDb } = require('../../db/connection');
const logger = require('../../utils/logger');

const SINCE = '1.4.0'; // the first agent that can
const AGAIN_MS = 5 * 60000;
const last = new Map(); // peer → { can, at }: a write only when it changed, a look now and then

/** With the version of the app (clientUpdates.recordRequest), for every call with a device token. Never throws. */
function note(peerId, platform, features, now = Date.now()) {
  if (platform !== 'linux' || !Number.isSafeInteger(peerId)) return;
  const can = String(features || '').slice(0, 200).split(',').some((f) => f.trim() === 'mcp');
  const was = last.get(peerId);
  if (was && was.can === can && now - was.at < AGAIN_MS) return;
  try {
    // an older version may have been put in again
    if (can) getDb().prepare('INSERT INTO mcp_agents (peer_id, seen_at) VALUES (?, ?) ON CONFLICT(peer_id) DO UPDATE SET seen_at = excluded.seen_at').run(peerId, now);
    else getDb().prepare('DELETE FROM mcp_agents WHERE peer_id = ?').run(peerId);
    last.set(peerId, { can, at: now });
  } catch (e) { logger.debug({ err: e.message, peerId }, 'mcp: features of the agent not noted'); }
}
const can = (peerId) => getDb().prepare('SELECT 1 FROM mcp_agents WHERE peer_id = ?').get(peerId) !== undefined;

/** Is this version too old for it? One that is not, and has not said so yet, will with its next calls. */
const old = (version) => { const c = require('../clientUpdates').compareVersions(version, SINCE); return c === null || c < 0; };

module.exports = { note, can, old };
