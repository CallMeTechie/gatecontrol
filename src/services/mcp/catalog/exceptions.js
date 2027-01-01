'use strict';

// Administration endpoints Claude Code cannot name, each with its reason (docs/feature-mcp.md „Stufe einer Funktion“).
// tests/mcp_catalog.test.js: every endpoint is an entry of the catalogue, or here, or in pending.json — exactly once.

/** Never, for no access and with no confirmation. The handlers refuse as well (personId, requirePerson). */
const LOCKED = Object.freeze([
  ['own_limits', /^\w+ \/mcp(?:\/|$)/],
  ['own_limits', /^\w+ \/net-trial(?:\/|$)/], // „Passt so“ is the word of a person who still gets here (docs/feature-net-trial.md)
  ['own_limits', /^POST \/routes\/:id\/keep$/], // the end of an address of its own
  ['person_choice', /^POST \/gateways\/:id\/dns\/home-choice(?:\/|$)/], // which filter holds at home is the word of a person (services/homeChoice.js)
  ['own_signin', /^\w+ \/(?:me|profile)(?:\/|$)/],
  ['own_signin', /^\w+ \/settings\/(?:profile|password|language)$/],
  // a new computer in the name of this person, and what is shown there is for their eyes (docs/feature-linux-pairing.md)
  ['own_device', /^\w+ \/linux-pairing(?:\/|$)/],
  ['assistant', /^\w+ \/assistant(?:\/|$)/],
  ['session', /^POST \/gateways\/:id\/ssh\/(?:reauth|session|scan|install|recordings\/:rid\/play)$/],
  ['session', /^(?:POST|PUT) \/gateway-ssh(?:\/|$)/],
  ['session', /^PUT \/gateways\/:id\/ssh$/],
  ['session', /^POST \/users\/:id\/kiosk\/pair$/],
  ['notices', /^PUT \/notify\/(?:settings|rules\/:eventId)$/],
]);

/** Not callable this way; what replaces it, if anything, comes with later parts. */
const OTHER = Object.freeze({
  // decided: only a person does this, on the page
  by_hand: ['POST /settings/restore', 'POST /settings/restore/preview', 'DELETE /settings/autobackup/:filename', 'DELETE /settings/backup/pre-migration/:name', 'POST /settings/clear-logs'],
  // a file: it goes to the computer, not through the model (part E: a claim ticket)
  file: ['GET /gateways/:id/radio/zigbee/backups/:backup', 'GET /gateways/:id/update-sh', 'GET /logs/access/export', 'GET /logs/activity/export', 'GET /logs/events/export', 'GET /logs/server/export',
    'GET /peers/:id/support-bundles/:bundleId/download', 'GET /settings/autobackup/download/:filename', 'GET /settings/backup', 'GET /settings/backup/pre-migration/:name', 'GET /storage-targets/:id/lost.csv', 'GET /system/update-sh'],
  // the answer is a secret (private key of a device)
  secret: ['GET /peers/:id/config', 'GET /peers/:id/qr'],
  // never ends (server-sent events)
  stream: ['GET /plugins/:id/events', 'GET /routes/:id/trace'],
  // belongs to a dialog a person has open in the browser
  dialog: ['GET /cloud-accounts/drafts/:id', 'GET /cloud-accounts/folders', 'GET /gateways/:id/netwatch/devices/:deviceId/forget', 'GET /logs/events/export/preview', 'GET /settings/restore/run/:id', 'GET /gateways/:id/from-backup'],
  // the same is in another function; asked for by its key or number, it would answer „is there one with …?“ about hidden text
  // several addresses at once: one step for each, so that the person sees every one of them
  // members of a group of gateways: always the whole list with its order; into a group goes an address by its target
  covered: ['POST /gateway-pools/:id/members', 'PUT /gateway-pools/:id/members/:peerId', 'DELETE /gateway-pools/:id/members/:peerId', 'DELETE /gateway-pools/:id', 'POST /gateway-pools/:id/migrate-routes', 'GET /logs/events/item', 'GET /logs/problems/item', 'POST /routes/batch', 'POST /routes/relocate', 'PUT /routes/:id/toggle', 'POST /settings/route-guard/routes/:id/vpn-only', 'PUT /gateways/:id/wlan/devices/:mac/name'],
  // GET, but it does something (makes the key pair when there is none): looked at like a change (pending until then)
  acts: ['GET /settings/backup/ssh-key', 'GET /settings/vpn-cert/test', 'GET /tls/preflight/:host', 'GET /peers/:id/support-bundles/:bundleId'],
  // names of the files of everybody: for the administrator's eyes, not for the model
  names: ['GET /plugins/:id/media/areas/:area/missing'],
  // pages of the handbook: long HTML for people
  handbook: ['GET /gateways/handbook', 'GET /plugins/:id/handbook'],
  // the API of the plugins behind one endpoint (part H)
  plugin: ['ALL /plugins/:id/api/{*rest}'],
  // nothing to manage: a sign of life, the old API of the apps
  none: ['GET /ping', 'GET /rdp/status', 'GET /rdp/:id/status', 'GET /rdp/:id/wol/status', 'POST /rdp/:id/wol'],
});

const reasons = new Map(Object.entries(OTHER).flatMap(([why, list]) => list.map((e) => [e, why])));

/** 'POST /mcp/stop' → { locked: true, why: 'own_limits' } | { locked: false, why: 'file' } | null */
function exceptionOf(endpoint) {
  const l = LOCKED.find(([, re]) => re.test(endpoint));
  if (l) return { locked: true, why: l[0] };
  return reasons.has(endpoint) ? { locked: false, why: reasons.get(endpoint) } : null;
}

module.exports = { LOCKED, OTHER, exceptionOf };
