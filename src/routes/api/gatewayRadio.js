'use strict';

// Admin API of the tab "Funk" of a gateway (phase 3c, step 2 — services/homeRadio.js),
// mounted at /api/v1/gateways next to routes/api/gateways.js behind requireAuth +
// apiLimiter + CSRF + requireAdmin (routes/api/index.js). Admin SESSION only.
//
//   GET    /:id/radio                     switches, sticks, Zigbee, Bluetooth, Thread, sensors (live from the gateway)
//   POST   /:id/radio/zigbee/pair         { seconds? } "Anlernen starten" (3 minutes)
//   POST   /:id/radio/zigbee/retry        get deCONZ's API key again
//   POST   /:id/radio/zigbee/unlock       „Alexa koppeln“: deCONZ takes new API keys for 60 s (Echo, audited)
//   PUT    /:id/radio/sensors/:mac        { accepted?, name?, key? } "Übernehmen" / rename / key of an encrypted sensor
//   DELETE /:id/radio/sensors/:mac        forget a sensor
//   POST   /:id/radio/zigbee/remove       { ieee } a zigbee2mqtt device leaves the network
//   POST   /:id/radio/thread/form         { name? } a new Thread network
//   POST   /:id/radio/thread/join         { dataset } join the network of another border router (TLV hex, never stored)
//   POST   /:id/radio/thread/dataset      the active dataset for a Matter controller (audited, never stored)
//   PUT    /:id/radio/sticks              { id, use: auto | zigbee | thread | none } set a stick by hand (capability radio-stick-assign)
//   POST   /:id/radio/zigbee/touchlink/scan              "Suchen" — lamps of other Zigbee networks nearby (capability radio-touchlink)
//   GET    /:id/radio/zigbee/touchlink                   state and hits of the last search (lamps of this gateway left out)
//   POST   /:id/radio/zigbee/touchlink/identify { ieee } "Blinken lassen"
//   POST   /:id/radio/zigbee/touchlink/reset    { ieee } "Zurücksetzen" — the gateway opens the network 60 s itself (audited)
//   POST   /:id/radio/zigbee/firmware/status    { check? } firmware of the radio module, job, backups (capability radio-firmware)
//   POST   /:id/radio/zigbee/firmware/update    { version } "Jetzt aktualisieren" — locked while the home alarm is armed (audited)
//   GET    /:id/radio/zigbee/backups/:backup             a backup of the Zigbee network (gzip, holds the network key; no-store)
// Zigbee-Diagnose (services/zigbeeDiag.js; capabilities radio-diag, radio-channel, radio-netmap):
//   POST   /:id/radio/zigbee/diag             { refresh? } score, findings, devices (names/rooms of Smart Home), host, channel, Wi-Fi
//   POST   /:id/radio/zigbee/diag/wifi        { rescan? } „WLAN neu messen“ (channel, width, signal — never names)
//   POST   /:id/radio/zigbee/netmap           zigbee2mqtt: „Karte neu aufnehmen“ (at most every 10 minutes)
//   GET    /:id/radio/zigbee/netmap           the last map (nodes, links with LQI)
//   POST   /:id/radio/zigbee/channel/plan     the best channel, a score per channel, what locks a change now
//   POST   /:id/radio/zigbee/channel/change   { channel, at: now | night, confirm: true } — locked while the home alarm is armed,
//                                             the firmware is updated or deCONZ is not running (audited)
//   POST   /:id/radio/zigbee/channel/status   the job (planned, running, checking 24 h, done, failed)
//   POST   /:id/radio/zigbee/channel/cancel   drop a change planned for the night (audited)
// The switches themselves go through PUT /:id/features { radio: { zigbee, ble } }.

const { Router } = require('express');
const { requireAdminSession } = require('../../middleware/auth');
const radio = require('../../services/homeRadio');
const features = require('../../services/gatewayFeatures');
const diag = require('../../services/zigbeeDiag');
const logger = require('../../utils/logger');

const router = Router();

const STATUS = {
  not_found: 404, invalid: 400, invalid_key: 400, invalid_dataset: 400, gateway_unsupported: 409, unavailable: 409, not_running: 409, key_needed: 409,
  has_network: 409, no_network: 409, gateway_unreachable: 502, gateway_error: 502, deconz_failed: 502, otbr_failed: 502,
  busy: 409, firmware_update: 409, no_update: 409, service_outdated: 409, no_flasher: 409, unknown_module: 409, not_deconz: 409, alarm_armed: 409,
  same: 409, no_wifi: 409, too_soon: 409, not_z2m: 409,
};

function fail(res, err) {
  const code = (err && err.code) || 'internal';
  if (!STATUS[code]) logger.error({ err: err && err.message }, 'gateway radio admin API failed');
  const extra = code === 'alarm_armed' && err.alarm ? { alarm: err.alarm } : (code === 'too_soon' && Number.isInteger(err.retryAfter) ? { retryAfter: err.retryAfter } : {});
  if ((code === 'no_wifi' || code === 'too_soon') && typeof err.reason === 'string') extra.reason = err.reason;
  return res.status(STATUS[code] || 500).json({ ok: false, code, error: STATUS[code] ? err.message : 'internal error', ...extra });
}

const handle = (fn) => async (req, res) => {
  try {
    res.set('Cache-Control', 'no-store');
    const out = await fn(req, res);
    if (!res.headersSent) res.json({ ok: true, ...out });
  } catch (e) { fail(res, e); }
};

function gw(req) { return features.needGateway(req.params.id); }

function audit(req, g, event, text, details) {
  try {
    let user = null;
    try { const u = require('../../services/users').getById(req.session.userId); user = u ? u.username : null; } catch { user = null; }
    require('../../services/activity').log(event, text, { source: 'admin', ipAddress: req.ip, severity: 'info', details: { peer_id: g.id, ...(user ? { user } : {}), ...details } });
  } catch { /* best-effort */ }
}

router.get('/:id/radio', requireAdminSession, handle(async (req) => ({ radio: await radio.view(gw(req).id) })));

router.post('/:id/radio/zigbee/pair', requireAdminSession, handle(async (req) => {
  const g = gw(req);
  const s = req.body && req.body.seconds;
  if (s !== undefined && !(Number.isInteger(s) && s >= 60 && s <= 254)) throw Object.assign(new Error('seconds: 60…254'), { code: 'invalid' });
  const r = await radio.pair(g.id, s);
  audit(req, g, 'gateway_zigbee_pairing', `Zigbee pairing started on gateway "${g.name}"`, {});
  return r;
}));

router.post('/:id/radio/zigbee/retry', requireAdminSession, handle(async (req) => radio.retry(gw(req).id)));

// „Alexa koppeln“ („Für Amazon Alexa freigeben“): the Echo creates its own key with POST /api — only while deCONZ is unlocked
router.post('/:id/radio/zigbee/unlock', requireAdminSession, handle(async (req) => {
  const g = gw(req);
  const r = await radio.unlock(g.id);
  audit(req, g, 'gateway_zigbee_unlocked', `deCONZ unlocked for 60 s on gateway "${g.name}" (new apps such as Alexa)`, {});
  return r;
}));

router.put('/:id/radio/sensors/:mac', requireAdminSession, handle((req) => {
  const g = gw(req);
  const s = radio.setSensor(g.id, req.params.mac, req.body);
  if (req.body && req.body.accepted === true) audit(req, g, 'gateway_ble_sensor_accepted', `Bluetooth sensor ${s.mac} taken over on gateway "${g.name}"`, { mac: s.mac });
  // never the key itself
  if (req.body && 'key' in req.body) audit(req, g, s.hasKey ? 'gateway_ble_sensor_key_set' : 'gateway_ble_sensor_key_removed', `Key of Bluetooth sensor ${s.mac} ${s.hasKey ? 'set' : 'removed'} on gateway "${g.name}"`, { mac: s.mac });
  return { sensor: s };
}));

router.post('/:id/radio/zigbee/remove', requireAdminSession, handle(async (req) => {
  const g = gw(req);
  const ieee = req.body && req.body.ieee;
  const r = await radio.removeZigbee(g.id, ieee);
  audit(req, g, 'gateway_zigbee_device_removed', `Zigbee device ${String(ieee).toLowerCase()} removed on gateway "${g.name}"`, { ieee: String(ieee).toLowerCase() });
  return r;
}));

router.post('/:id/radio/thread/form', requireAdminSession, handle(async (req) => {
  const g = gw(req);
  const r = await radio.threadForm(g.id, req.body && req.body.name);
  audit(req, g, 'gateway_thread_formed', `Thread network formed on gateway "${g.name}"`, {});
  return r;
}));

router.post('/:id/radio/thread/join', requireAdminSession, handle(async (req) => {
  const g = gw(req);
  const r = await radio.threadJoin(g.id, req.body && req.body.dataset);
  audit(req, g, 'gateway_thread_joined', `Thread network of another border router taken over on gateway "${g.name}"`, {});
  return r;
}));

router.post('/:id/radio/thread/dataset', requireAdminSession, handle(async (req) => {
  const g = gw(req);
  const r = await radio.threadDataset(g.id);
  audit(req, g, 'gateway_thread_dataset_shown', `Thread dataset shown for gateway "${g.name}"`, {});
  return r;
}));

router.put('/:id/radio/sticks', requireAdminSession, handle((req) => {
  const g = gw(req);
  let user = null;
  try { const u = require('../../services/users').getById(req.session.userId); user = u ? u.username : null; } catch { user = null; }
  // the change itself is logged as gateway_features_changed (services/gatewayFeatures.js)
  return radio.setStick(g.id, req.body, { ip: req.ip, user });
}));

// ─── Touchlink and the firmware of the radio module ───────────────────
router.post('/:id/radio/zigbee/touchlink/scan', requireAdminSession, handle(async (req) => radio.touchlinkScan(gw(req).id)));
router.get('/:id/radio/zigbee/touchlink', requireAdminSession, handle(async (req) => radio.touchlinkResult(gw(req).id)));
router.post('/:id/radio/zigbee/touchlink/identify', requireAdminSession, handle(async (req) => radio.touchlinkAction(gw(req).id, 'identify', req.body && req.body.ieee)));
router.post('/:id/radio/zigbee/touchlink/reset', requireAdminSession, handle(async (req) => {
  const g = gw(req);
  const r = await radio.touchlinkAction(g.id, 'reset', req.body && req.body.ieee);
  const ieee = String(req.body.ieee).trim().toLowerCase();
  const name = typeof (req.body && req.body.name) === 'string' ? req.body.name.replace(/\p{Cc}/gu, ' ').trim().slice(0, 60) : '';
  audit(req, g, 'gateway_zigbee_touchlink_reset', `Lamp ${ieee}${name ? ' (' + name + ')' : ''} reset over Touchlink on gateway "${g.name}"`, { ieee, ...(name ? { lamp: name } : {}) });
  return r;
}));

router.post('/:id/radio/zigbee/firmware/status', requireAdminSession, handle(async (req) => radio.firmwareStatus(gw(req).id, !!(req.body && req.body.check === true))));
router.post('/:id/radio/zigbee/firmware/update', requireAdminSession, handle(async (req) => {
  const g = gw(req);
  const version = req.body && req.body.version;
  let r;
  try { r = await radio.firmwareUpdate(g.id, version); } catch (e) {
    if (e && e.code === 'alarm_armed') audit(req, g, 'gateway_zigbee_firmware_locked', `Zigbee firmware update refused on gateway "${g.name}": the home alarm is armed`, { to: String(version || '').toLowerCase() });
    throw e;
  }
  audit(req, g, 'gateway_zigbee_firmware_update', `Zigbee firmware update to ${r.version} started on gateway "${g.name}"`, { to: r.version });
  return r;
}));
// the backup holds the Zigbee network key: admin session only, passed through as it is, never cached
router.get('/:id/radio/zigbee/backups/:backup', requireAdminSession, async (req, res) => {
  res.set('Cache-Control', 'no-store');
  try {
    const g = gw(req);
    const b = await radio.backupDownload(g.id, req.params.backup);
    audit(req, g, 'gateway_zigbee_backup_downloaded', `Backup ${req.params.backup} of the Zigbee network downloaded from gateway "${g.name}"`, { backup: req.params.backup });
    res.set('Content-Type', 'application/gzip');
    res.set('Content-Disposition', `attachment; filename="${b.filename}"`);
    res.set('X-Content-Type-Options', 'nosniff');
    return res.end(b.body);
  } catch (e) { return fail(res, e); }
});

// ─── Zigbee-Diagnose and the guided change of the channel ─────────────
router.post('/:id/radio/zigbee/diag', requireAdminSession, handle(async (req) => ({ diag: await diag.diagnosis(gw(req).id, { refresh: !!(req.body && req.body.refresh === true) }) })));
router.post('/:id/radio/zigbee/diag/wifi', requireAdminSession, handle(async (req) => diag.wifi(gw(req).id, !!(req.body && req.body.rescan === true))));
router.post('/:id/radio/zigbee/netmap', requireAdminSession, handle(async (req) => diag.netmapStart(gw(req).id)));
router.get('/:id/radio/zigbee/netmap', requireAdminSession, handle(async (req) => diag.netmapResult(gw(req).id)));
router.post('/:id/radio/zigbee/channel/plan', requireAdminSession, handle(async (req) => diag.channelPlan(gw(req).id)));
router.post('/:id/radio/zigbee/channel/status', requireAdminSession, handle(async (req) => diag.channelStatus(gw(req).id)));
router.post('/:id/radio/zigbee/channel/change', requireAdminSession, handle(async (req) => {
  const g = gw(req);
  const b = req.body || {};
  let user = null;
  try { const u = require('../../services/users').getById(req.session.userId); user = u ? u.username : null; } catch { user = null; }
  const to = Number(b.channel);
  let r;
  try { r = await diag.channelChange(g.id, b, { user }); } catch (e) {
    if (e && (e.code === 'alarm_armed' || e.code === 'firmware_update' || e.code === 'not_running')) {
      audit(req, g, 'gateway_zigbee_channel_locked', `Change of the Zigbee channel refused on gateway "${g.name}" (${e.code})`, { to: Number.isInteger(to) ? to : null, reason: e.code });
    }
    throw e;
  }
  const night = r.job && r.job.state === 'scheduled';
  audit(req, g, 'gateway_zigbee_channel_change', night
    ? `Change of the Zigbee channel to ${to} planned for ${r.job.at} on gateway "${g.name}"`
    : `Change of the Zigbee channel to ${to} started on gateway "${g.name}"`, { to, from: r.job ? r.job.from : null, planned: night, ...(night ? { at: r.job.at } : {}) });
  return r;
}));
router.post('/:id/radio/zigbee/channel/cancel', requireAdminSession, handle(async (req) => {
  const g = gw(req);
  const r = diag.channelCancel(g.id);
  audit(req, g, 'gateway_zigbee_channel_cancel', `Planned change of the Zigbee channel to ${r.job.to} cancelled on gateway "${g.name}"`, { to: r.job.to });
  return r;
}));

router.delete('/:id/radio/sensors/:mac', requireAdminSession, handle((req) => radio.removeSensor(gw(req).id, req.params.mac)));

module.exports = router;
