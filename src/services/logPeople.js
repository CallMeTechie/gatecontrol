'use strict';

// Which entries of the server's log say that a person was there: signed in, opened something, came home with a device.
// Even without a name that tells, in a small household, who it was and when. With `people=0` the endpoints of the logs
// leave them out (services/mcp/catalog: what Claude Code may read); the pages of the administrator show everything.

const { getDb } = require('../db/connection');

/** Names of fields, small and without „_“ and „-“. */
const PERSON = /^(?:displayname|device|hostname|(?:peer|device|client)name|who|by|to|phone|label|uid|session|ua|(?:\w*user|member|person|owner|resident|visitor)(?:name|id|ids|s)?|\w*tokenid|account(?:name|id)?|\w*e?mail|identifier|login|\w*sessionid|sid|\w*passkeyid|installationid|rdpid|recording|\w*ip|\w*address|mac|useragent)$/;
/**
 * Said without such a field: what an address leads to does not answer, or does again; and that somebody was at it just then —
 * sent a form, signed in, opened a page of their own, a screen or a shared link, got a message through a bridge.
 */
const SAID = new RegExp(['csrf', 'circuit breaker', '\\b(?:app |household )?sign-in', '\\blogin\\b', 'passkey', '\\b2FA\\b', 'second-factor', 'session (?:destroy|regeneration|token)', 'kiosk', 'pairing', 'portal (?:/|PIN|groups)', 'PIN check',
  '^me[:/]', 'remote (?:screen|term|session|recording)', 'guac tunnel closed', 'file area', 'cloud connection', 'bridges: (?:a transaction|an event|events|history)', 'fingerprint mismatch', '(?:share|public) (?:link|endpoint)', 'enrollment', '^(?:Heartbeat|Status report) failed',
  'client (?:config|registration|enrollment)', 'support bundle upload', 'OIDC', 'invitation', 'confirmation failed'].join('|'), 'i');
/** A device in the VPN: a gateway is none of a person. */
const DEVICE = /^(?:\w*peer(?:s|id|ids)?|deviceid|targetid)$/;

function gateways() {
  try { return new Set(getDb().prepare("SELECT id FROM peers WHERE peer_type = 'gateway'").all().map((r) => String(r.id))); } catch { return new Set(); }
}

/** A web address: one that leads to somebody's device says when that is there (mcp/presence.js). */
const ROUTE = /^(?:routes?(?:ids?)?|domain|host|fqdn)$/;
function addresses() { try { return require('./mcp/presence').others(null); } catch { return null; } }

/** → (fields of an entry) => does it tell of a person? One for each question: the gateways are looked up once. */
function finder() {
  let known = null;
  let led = null;
  // nobody can say where it leads: then it counts as somebody's
  const theirs = (v) => { led = led || addresses(); return !led || (Array.isArray(v) ? v : [v]).some((x) => led.routes.has(Number(x)) || led.names.has(String(x).toLowerCase())); };
  const gateway = (v) => { known = known || gateways(); return (Array.isArray(v) ? v : [v]).every((x) => known.has(String(x))); };
  const tells = (fields, deep) => {
    if (Array.isArray(fields)) return fields.slice(0, 100).some((x) => x !== null && typeof x === 'object' && tells(x, deep));
    for (const [k, v] of Object.entries(fields || {})) {
      if (v === null || v === undefined) continue;
      const name = k.toLowerCase().replace(/[_-]/g, '');
      if (PERSON.test(name) || (DEVICE.test(name) && !gateway(v)) || (ROUTE.test(name) && theirs(v))) return true;
      if (deep && typeof v === 'object' && tells(v, deep - 1)) return true;
    }
    return false;
  };
  return (fields) => tells(fields, 3);
}

/**
 * What a line is about, not what every line has (pid, hostname): `fields` without those.
 * Query `people` → null (everything) or a test (level, fields, msg) => may stay. Only warnings and errors stay: what went
 * well is what somebody did.
 */
function filterOf(value) {
  if (value !== '0') return null;
  const person = finder();
  return (level, fields, msg) => (level === 'warn' || level === 'error') && !SAID.test(String(msg || '')) && !person(fields);
}

module.exports = { filterOf };
