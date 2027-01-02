'use strict';

// Notifications: one recipient for every notification mail, the catalogue of
// events a notification can be sent for, and which of them go out by e-mail.
//
// Storage (settings table):
//   notifications.email   the recipient — one address or several, comma
//                         separated. Replaces alerts.email and
//                         monitoring.alert_email (migration 87 merges them;
//                         recipient() still reads the old keys once when a
//                         backup from before the migration is restored).
//   alerts.email_events   comma-separated EVENT TYPES that are mailed. The
//                         settings page shows one row per catalogue event and
//                         writes all types of a ticked row; old lists written
//                         per group (security, peers, routes, system) keep
//                         working because a row counts as ticked when any of
//                         its types is in the list.
//
// Two rows are not mailed by the generic activity mail but by their own
// sender, from the same list: route_down / route_up (services/monitor.js,
// with target and response time) and the update mails
// (services/updateNotify.js). Both used to have their own switch
// (monitoring.email_alerts, notify.update_email) — migration 87 folds them in.
//
// Webhooks use the same catalogue as allow-list for their event selection
// (`webhooks.events`: '*' or a list of types, see parseWebhookEvents).

const settings = require('./settings');

const K_RECIPIENT = 'notifications.email';
const K_EVENTS = 'alerts.email_events';
const LEGACY_RECIPIENT_KEYS = ['alerts.email', 'monitoring.alert_email'];

// Rows of the event matrix. `id` is the row (i18n st.event.<id>), `types` the
// event types it stands for. `free`: mailing it does not need the
// email_alerts licence (it had its own unlicensed switch before).
const CATALOGUE = [
  { id: 'security', events: [
    { id: 'login_failed', types: ['login_failed', 'login_2fa_failed', 'passkey_login_failed', 'app_signin_failed'] },
    { id: 'account_locked', types: ['account_locked'] },
    { id: 'password_changed', types: ['password_changed'] },
    // The sign-in of an account changed (services/loginFactors.js): 2FA on / off / reset, passkey added / removed, new
    // recovery codes. The person concerned also gets an own message.
    { id: 'login_factor', types: ['user_2fa_enabled', 'passkey_added', 'user_2fa_recovery_regenerated', 'user_2fa_disabled', 'passkey_removed', 'user_2fa_reset'] },
    { id: 'waf_ip_banned', types: ['waf_ip_banned'] },
    // IP block over every entry point (services/ipBlock.js): a ban of one
    // day (third ban in a row) and many bans at once.
    { id: 'ip_block', types: ['ip_blocked_day', 'ip_blocked_admin', 'ip_block_mass'] },
    // VPN misuse (services/vpnGuard.js): one key at two places, a new country.
    { id: 'vpn_misuse', types: ['vpn_key_shared', 'vpn_new_country'] },
    // Virus scan (services/scan): a finding, the scanner not reachable, old signatures.
    { id: 'malware', types: ['malware_found', 'malware_scanner_unreachable', 'malware_signatures_old'] },
    // „Fernwartung per SSH“ (services/gatewaySsh): an SSH session on a gateway started, one was refused (wrong
    // confirmation, host key not matching), the host key of a gateway changed (reinstalled)
    { id: 'gateway_ssh', types: ['gateway_ssh_started', 'gateway_ssh_denied', 'gateway_ssh_host_key_changed'] },
  ] },
  { id: 'peers', events: [
    { id: 'peer_connection', types: ['peer_connected', 'peer_disconnected'] },
    { id: 'peer_lifecycle', types: ['peer_created', 'peer_deleted'] },
    { id: 'peer_expired', types: ['peer_expired'] },
    // Devices whose app access had ended and that may still get into the VPN (services/deviceAccess.js): once
    { id: 'peer_access_ended', types: ['devices_access_ended'] },
    // The internet was unblocked by hand on a PC whose kill switch is prescribed (services/killswitchFreed.js)
    { id: 'killswitch_freed', types: ['killswitch_freed'] },
    { id: 'gateway_state', types: ['gateway_down', 'gateway_alive', 'gateway_offline', 'gateway_recovered'] },
    // A gateway keeps going away and coming back (services/gatewayFlap.js): once per episode, and its end.
    // Meanwhile the row above stays silent unless the gateway stays away.
    { id: 'gateway_flap', types: ['gateway_flap_warning', 'gateway_flap_ended'] },
  ] },
  { id: 'routes', events: [
    { id: 'route_state', types: ['route_down', 'route_up'], free: true },
    { id: 'route_lifecycle', types: ['route_created', 'route_deleted'] },
    // An access list that is on and holds nobody, or that the update switched off (services/emptyLists.js): once per address
    { id: 'route_list', types: ['route_list_empty', 'route_list_own', 'route_list_off'] },
  ] },
  { id: 'system', events: [
    { id: 'system_restart', types: ['system_start', 'wg_restart'] },
    { id: 'backup_restored', types: ['backup_restored'] },
    // autobackup_incomplete: a backup in which a plugin part is missing (services/autobackup.js);
    // offsite_backup_*: the copy on an external target (services/offsite), once per disturbance
    { id: 'backup_problem', types: ['backup_reminder', 'autobackup_failed', 'autobackup_incomplete', 'offsite_backup_failed', 'offsite_backup_recovered'] },
    // Certificates (services/certAlerts.js): not issued / renewed, runs out soon, fine again — once per disturbance
    { id: 'certificates', types: ['tls_renewal_failed', 'tls_expiring', 'tls_recovered'] },
    { id: 'update', types: ['update_installed', 'update_rolled_back', 'update_failed'], free: true },
    // The self-update of a gateway failed (services/gatewayUpdateReport.js): once per update
    { id: 'gateway_update', types: ['gateway_update_failed'] },
    // The web server of GateControl does not start, or runs again (services/webServer.js)
    { id: 'webserver', types: ['webserver_down', 'webserver_up'] },
    { id: 'resources', types: ['resource_alert', 'resource_recovered', 'gateway_disk_alert', 'gateway_disk_recovered'] },
    // A storage target (docs/storage-targets.md) has failed for 15 minutes —
    // plugin media wait on this server — and works again.
    { id: 'storage_problem', types: ['storage_target_unreachable', 'storage_target_recovered', 'storage_files_missing'] },
    // A device sent a support bundle (docs/feature-support-bundle.md); the
    // inbox is System › Support-Pakete. System topic: admins only.
    { id: 'support_bundle', types: ['support_bundle_uploaded'] },
    // Plugin updates (docs/plugins.md "Updates"): new versions in the official
    // catalogue, nightly automatic updates, an update waiting for approval.
    { id: 'plugin_updates', types: ['plugin_update_available', 'plugin_auto_updated', 'plugin_update_needs_approval'] },
    // The monthly AI budget (docs/plugins.md "AI requests") at 80 % and used
    // up — each once a month.
    { id: 'ai_budget', types: ['ai_budget_warning', 'ai_budget_reached'] },
    // The assistant's own monthly limit (docs/feature-ki-assistent.md), apart
    // from the budget of the plugins: at 80 % and used up, each once a month.
    { id: 'assistant_budget', types: ['assistant_budget_warning', 'assistant_budget_reached'] },
    // Plans of the assistant (docs/feature-ki-assistent-plaene.md): one waits for a decision, one is through or
    // was not finished, one needs a look (a step whose state is not certain). The texts name nobody and nothing.
    { id: 'assistant_plan', types: ['assistant_plan_waiting', 'assistant_plan_human'] },
    { id: 'assistant_plan_result', types: ['assistant_plan_done', 'assistant_plan_failed'] },
    { id: 'assistant_plan_attention', types: ['assistant_plan_attention', 'assistant_plan_closed'] },
    // What the assistant noticed by itself (docs/feature-ki-assistent-beobachten.md): a suggestion, an observation, several
    // at once; an order of an administrator (only that person gets it); the weekly report. The texts name nobody and nothing.
    { id: 'assistant_watch', types: ['assistant_watch_plan', 'assistant_watch_note', 'assistant_watch_digest'] },
    { id: 'assistant_order', types: ['assistant_order_fired'] },
    { id: 'assistant_report', types: ['assistant_week_report'] },
    // The local AI (phase 3c, step 3 — services/ai/local.js) did not answer
    // (gateway offline, service ki down, too slow) — at most once an hour.
    { id: 'ai_local', types: ['ai_local_unreachable'] },
    // Logs & Monitoring: a problem marked resolved with "Benachrichtigen,
    // wenn es wieder auftritt" occurred again (services/logProblems.js).
    { id: 'log_problem', types: ['log_problem_returned'] },
  ] },
  // Home network behind the gateways (phase 3a): a new device in the home
  // network (network watch, collected per gateway at most every 10 minutes),
  // an internet outage longer than 5 minutes (after it ended, with duration
  // and cause), the UPS on battery / back on mains. Topic "network": admins only.
  { id: 'network', events: [
    { id: 'netwatch_new_device', types: ['netwatch_new_device'] },
    { id: 'inet_outage', types: ['inet_outage'] },
    { id: 'ups_state', types: ['ups_on_battery', 'ups_on_line'] },
    // phase 3b: the DNS filter of a gateway stopped answering (gateway offline
    // longer than 5 minutes, port 53 taken) — and its return
    { id: 'dns_filter', types: ['dns_filter_down', 'dns_filter_up'] },
    { id: 'home_choice', types: ['home_choice'] },
    // Notleitung (docs/feature-uplink-failover.md): the landline of a home network is gone and the gateways
    // use the backup router ("Internet ausgefallen – Notleitung aktiv"), the silent all-clear ("wieder
    // normal"); the backup line itself failed / works again, the landline is unstable, the volume at 80 % / used up
    { id: 'uplink_state', types: ['uplink_failover', 'uplink_restored'] },
    { id: 'uplink_backup', types: ['uplink_backup_down', 'uplink_backup_up', 'uplink_unstable', 'uplink_volume'] },
    // „Adressvergabe (DHCP)“ (docs/feature-home-dhcp.md): a foreign DHCP server in the home network, the DHCP of
    // the gateway not running (Kea stopped, gateway unreachable) — and its all-clear; the gateway hands out
    // addresses without a fixed address of its own, Kea refused the settings; the role started / stopped
    { id: 'dhcp_alarm', types: ['dhcp_foreign', 'dhcp_twice', 'dhcp_down', 'dhcp_ok'] },
    { id: 'dhcp_warn', types: ['dhcp_no_static', 'dhcp_invalid'] },
    { id: 'dhcp_state', types: ['dhcp_started', 'dhcp_stopped'] },
    // step 4 „Ausfallschutz“: a partner took over the address assignment / the partner is back (synced); the lease
    // sync is disturbed (certificate, clock, blocked channel, both hand out) / fine again; the backup took over
    { id: 'dhcp_ha', types: ['dhcp_ha_takeover', 'dhcp_ha_back', 'dhcp_ha_trouble', 'dhcp_ha_ok', 'dhcp_ha_backup'] },
    // step 5 „Haus-Failover“ (docs/feature-house-failover.md): the selected devices go over LTE ("Haus-Failover aktiv
    // über LTE") and the silent all-clear ("wieder normal"); the router address moved to another gateway; the data
    // volume of the devices over LTE at 80 % / used up
    { id: 'house_state', types: ['house_lte', 'house_normal'] },
    { id: 'house_router', types: ['house_router'] },
    { id: 'house_volume', types: ['house_volume'] },
  ] },
  // Hausalarm (docs/feature-wlan-guard.md): the WLAN guard of a gateway. wlan_attack = alarm "hoch" (radio
  // sensor and outage watcher both, critical); wlan_outage = alarm "mittel" (one stage alone: several watched
  // devices gone, a deauth flood without effect, the radio sensor gone) and the all-clear wlan_clear /
  // wlan_sensor_up. Topic "alarm": not admin-only, so household members can get it through the rule.
  { id: 'alarm', events: [
    { id: 'wlan_attack', types: ['wlan_attack'] },
    { id: 'wlan_outage', types: ['wlan_outage', 'wlan_deauth', 'wlan_sensor_down', 'wlan_clear', 'wlan_sensor_up'] },
  ] },
  // „Zigbee-Funk“ (services/zigbeeDiag.js, the draft "Zigbee-Diagnose"): a Zigbee device not seen any more (router after
  // 1 hour, battery devices after twice their usual interval, at least 25 hours), a router gone every day at the same
  // time (once per device, again after 7 days without it: "Wandschalter?"), the milder zigbee_router_flaky (short drop-outs
  // every day at the same time, or gone while the other routers of the room were not: a weak radio link — its own row,
  // priority info), deCONZ restarted or the radio module disconnected, undervoltage at the Pi;
  // after a change of the channel the devices that did not follow, and a planned change that could not run.
  // „Batterie schwach“ comes from the Smart Home plugin. Topic "radio": admins only, on by default.
  { id: 'radio', events: [
    { id: 'zigbee_device', types: ['zigbee_device_gone', 'zigbee_router_nightly'] },
    { id: 'zigbee_weak', types: ['zigbee_router_flaky'] },
    { id: 'zigbee_service', types: ['zigbee_deconz_restarted', 'zigbee_undervoltage'] },
    { id: 'zigbee_channel', types: ['zigbee_channel_missing', 'zigbee_channel_skipped'] },
  ] },
];

const EVENTS = [];
for (const g of CATALOGUE) for (const e of g.events) EVENTS.push({ ...e, group: g.id });
const ALLOWED_TYPES = new Set(EVENTS.flatMap((e) => e.types));
const FREE_TYPES = new Set(EVENTS.filter((e) => e.free).flatMap((e) => e.types));
// Mailed by their own sender (monitor.js / updateNotify.js), never by the
// generic activity mail — otherwise a route outage would arrive twice.
const DEDICATED_MAIL_TYPES = new Set(['route_down', 'route_up', 'update_installed', 'update_rolled_back', 'update_failed']);

// ─── Lists of event types ────────────────────────────────────────────────

/** 'a, b,,a' / ['a','b'] → ['a','b'] (trimmed, deduplicated, order kept). */
function parseList(value) {
  const raw = Array.isArray(value) ? value : String(value == null ? '' : value).split(',');
  const out = [];
  for (const v of raw) {
    const s = String(v == null ? '' : v).trim();
    if (s && !out.includes(s)) out.push(s);
  }
  return out;
}

/** Catalogue order (unknown types last, in their own order). */
function sortTypes(types) {
  const order = [...ALLOWED_TYPES];
  return [...types].sort((a, b) => {
    const ia = order.indexOf(a);
    const ib = order.indexOf(b);
    return (ia < 0 ? 1e6 : ia) - (ib < 0 ? 1e6 : ib);
  });
}

/** Row ids whose types appear in `types` (any of them — old group lists). */
function eventsFromTypes(types) {
  const set = new Set(parseList(types));
  return EVENTS.filter((e) => e.types.some((t) => set.has(t))).map((e) => e.id);
}

/** Row ids → every type of those rows. Unknown ids are ignored. */
function typesFromEvents(ids) {
  const want = new Set(parseList(ids));
  return EVENTS.filter((e) => want.has(e.id)).flatMap((e) => e.types);
}

/** The unknown entries of a type list (for a 400). */
function unknownTypes(types) {
  return parseList(types).filter((t) => !ALLOWED_TYPES.has(t));
}

// ─── Recipient ────────────────────────────────────────────────────────────

function joinRecipients(values) {
  const out = [];
  for (const v of values) {
    for (const part of String(v == null ? '' : v).split(',')) {
      const s = part.trim();
      if (s && !out.some((o) => o.toLowerCase() === s.toLowerCase())) out.push(s);
    }
  }
  return out.join(', ');
}

/**
 * The recipient of every notification mail ('' = none). The first read after
 * a restore of a pre-migration backup (key missing, old keys present) moves
 * the old addresses over and drops the old keys — that is the one fallback.
 */
function recipient() {
  const v = settings.get(K_RECIPIENT, null);
  if (v !== null) return String(v).trim();
  const legacy = joinRecipients(LEGACY_RECIPIENT_KEYS.map((k) => settings.get(k, '')));
  settings.set(K_RECIPIENT, legacy);
  try {
    const { getDb } = require('../db/connection');
    getDb().prepare(`DELETE FROM settings WHERE key IN (${LEGACY_RECIPIENT_KEYS.map(() => '?').join(',')})`).run(...LEGACY_RECIPIENT_KEYS);
  } catch { /* the value is stored; the old keys are only read once more */ }
  return legacy;
}

function setRecipient(value) {
  const v = joinRecipients([value]);
  settings.set(K_RECIPIENT, v);
  return v;
}

/** Each address of a recipient string ('' → []). */
function recipientList(value) {
  return parseList(value);
}

// ─── Which events are mailed ─────────────────────────────────────────────

function emailTypes() { return parseList(settings.get(K_EVENTS, '')); }

function setEmailTypes(types) {
  const list = sortTypes(parseList(types));
  settings.set(K_EVENTS, list.join(','));
  return list;
}

// Types added to an existing row later: mailed when the row's older type is
// on (the stored list of an installation predates the new type).
const LATER_TYPES = {
  autobackup_incomplete: 'autobackup_failed', offsite_backup_failed: 'autobackup_failed', offsite_backup_recovered: 'autobackup_failed',
  gateway_disk_alert: 'resource_alert', gateway_disk_recovered: 'resource_recovered',
  webserver_down: 'resource_alert', webserver_up: 'resource_recovered',
};

function wantsEmail(type) {
  const list = emailTypes();
  return list.includes(type) || (LATER_TYPES[type] !== undefined && list.includes(LATER_TYPES[type]));
}

/** Add or remove every type of a catalogue row. */
function setEventEmail(eventId, on) {
  const ev = EVENTS.find((e) => e.id === eventId);
  if (!ev) throw new Error('unknown event ' + eventId);
  const cur = emailTypes().filter((t) => !ev.types.includes(t));
  return setEmailTypes(on ? cur.concat(ev.types) : cur);
}

function eventEmailOn(eventId) {
  const ev = EVENTS.find((e) => e.id === eventId);
  return !!ev && eventsFromTypes(emailTypes()).includes(eventId);
}

/** Types that changed between two lists and need the email_alerts licence. */
function licensedChanges(before, after) {
  const a = new Set(parseList(before).filter((t) => !FREE_TYPES.has(t)));
  const b = new Set(parseList(after).filter((t) => !FREE_TYPES.has(t)));
  return [...new Set([...a, ...b])].filter((t) => a.has(t) !== b.has(t));
}

/** Should the generic activity mail go out for this type? */
function genericMailFor(type) {
  return !DEDICATED_MAIL_TYPES.has(type) && wantsEmail(type);
}

// ─── Webhook event selection ─────────────────────────────────────────────

class EventListError extends Error {
  constructor(message, invalid) {
    super(message);
    this.invalid = invalid || [];
  }
}

/**
 * The `events` of a webhook as stored: '*' (all events, including those
 * outside the catalogue) or a comma list of catalogue types. `undefined`
 * → '*' (create without a selection). An empty selection or an unknown type
 * throws EventListError ("Invalid webhook events: …").
 */
function parseWebhookEvents(input) {
  if (input === undefined || input === null) return '*';
  const list = parseList(input);
  if (list.includes('*')) return '*';
  if (!list.length) throw new EventListError('Invalid webhook events: empty selection');
  const bad = list.filter((t) => !ALLOWED_TYPES.has(t));
  if (bad.length) throw new EventListError('Invalid webhook events: ' + bad.join(', '), bad);
  return sortTypes(list).join(',');
}

/** Does a webhook with this `events` value receive `type`? */
function webhookReceives(events, type) {
  const v = String(events == null ? '' : events).trim();
  if (v === '*') return true;
  return parseList(v).includes(type);
}

module.exports = {
  CATALOGUE,
  EVENTS,
  ALLOWED_TYPES,
  FREE_TYPES,
  DEDICATED_MAIL_TYPES,
  K_RECIPIENT,
  K_EVENTS,
  LEGACY_RECIPIENT_KEYS,
  parseList,
  sortTypes,
  eventsFromTypes,
  typesFromEvents,
  unknownTypes,
  joinRecipients,
  recipient,
  setRecipient,
  recipientList,
  emailTypes,
  setEmailTypes,
  wantsEmail,
  setEventEmail,
  eventEmailOn,
  licensedChanges,
  genericMailFor,
  EventListError,
  parseWebhookEvents,
  webhookReceives,
};
