'use strict';

// A gateway that is switched off or deleted here gets no new settings any more and goes on with its last ones, as long as the
// device runs (docs/feature-home-dhcp.md „Abgehängtes Gateway“). What somebody should know before: only what is on there.

const logger = require('../utils/logger');

const ON = {
  // hands out the addresses at home
  dhcp: (id) => require('./homeDhcp').settingsOf(id).stage === 'on',
  // its alarms are not taken any more
  wlan: (id) => { const w = require('./gatewayFeatures').get(id).wlanguard; return w.enabled || (!!w.sensor && w.sensor.enabled); },
  // holds the router address of the house only until it is started again
  house: (id) => { const h = require('./homeFailover').houseOf(id); return !!h && h.settings.stage !== 'off' && h.settings.members.includes(Number(id)); },
  // blocks by the last state. The setting goes for the whole home: one that says it does not filter is left out
  dns: (id) => {
    if (!require('./homeDns').get(id).enabled) return false;
    const f = require('./gatewayFeatures');
    const said = require('./homeDns').telemetryDns(f.telemetryOf(f.needGateway(id)));
    return !said || said.running || said.state === 'starting';
  },
};
/** → ['dhcp' | 'wlan' | 'house' | 'dns'], empty for a device that is no gateway. Never throws: it is a hint. */
function goesOn(id) {
  if (!require('../db/connection').getDb().prepare("SELECT 1 FROM peers WHERE id = ? AND peer_type = 'gateway'").get(id)) return [];
  return Object.keys(ON).filter((k) => { try { return ON[k](id); } catch (e) { logger.debug({ err: e.message, id, what: k }, 'gateway: not known what goes on there'); return false; } });
}

module.exports = { goesOn };
