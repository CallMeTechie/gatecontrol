'use strict';

// Server part of the radio test plugin (tests/gateway_radio.test.js): gc.radio
// through its admin API (/api/v1/plugins/radio-demo/api/…): sensors, zigbee2mqtt devices, a command; the
// administrator's actions (tests/plugin_radio_actions.test.js: /admin { op, gatewayId?, ieee?, seconds?, actorId? }).

const ADMIN = ['connectSmarthome', 'gateways', 'pair', 'pairState', 'touchlinkIdentify', 'touchlinkReset', 'touchlinkResult', 'touchlinkScan'];

module.exports = {
  async request(req, gc) {
    if (req.path === '/has') return { json: { ok: true, radio: !!gc.radio, admin: gc.radio ? ADMIN.filter((k) => typeof gc.radio[k] === 'function') : [] } };
    if (req.path === '/admin') {
      const b = { ...(req.query || {}), ...(req.body || {}) };
      const o = { actorId: b.actorId === undefined ? req.user && req.user.id : Number(b.actorId), ...(b.seconds !== undefined ? { seconds: Number(b.seconds) } : {}) };
      const id = Number(b.gatewayId);
      try {
        let result;
        if (b.op === 'gateways') result = await gc.radio.gateways(o);
        else if (b.op === 'touchlinkIdentify' || b.op === 'touchlinkReset') result = await gc.radio[b.op](id, b.ieee, o);
        else if (ADMIN.includes(b.op)) result = await gc.radio[b.op](id, o);
        else return { status: 404, json: { ok: false } };
        return { json: { ok: true, result } };
      } catch (e) { return { json: { ok: false, code: e.code || null, reason: e.reason || null } }; }
    }
    if (req.path === '/sensors') {
      try { return { json: { ok: true, result: await gc.radio.sensors() } }; } catch (e) { return { json: { ok: false, code: e.code || null } }; }
    }
    if (req.path === '/zigbee') {
      try { return { json: { ok: true, result: await gc.radio.zigbee() } }; } catch (e) { return { json: { ok: false, code: e.code || null } }; }
    }
    if (req.path === '/command') {
      const b = req.body || {};
      try { return { json: { ok: true, result: await gc.radio.command(b.id, b.set) } }; } catch (e) { return { json: { ok: false, code: e.code || null } }; }
    }
    return { status: 404, json: { ok: false } };
  },
};
