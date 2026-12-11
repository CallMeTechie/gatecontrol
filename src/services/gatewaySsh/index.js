'use strict';

// „Fernwartung per SSH“ of the gateways with the GateControl SSH key — a core function (docs/feature-gateway-ssh.md).
//
//   keys.js     the one ed25519 key of this server: create, renew (rotation), revoke; private half in the vault
//   gateway.js  the switch per gateway, features.ssh of the config pull, the host key pinned from the heartbeat
//   access.js   the narrow core access to the terminal: administrators, re-authentication, tickets, log
//   manual.js   Docker / Synology: put the line in once with a password (never automatic)

module.exports = {
  keys: require('./keys'),
  gateway: require('./gateway'),
  access: require('./access'),
  manual: require('./manual'),
};
