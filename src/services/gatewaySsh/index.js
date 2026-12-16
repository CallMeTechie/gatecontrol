'use strict';

// „Fernwartung per SSH“ of the gateways with the GateControl SSH key — a core function (docs/feature-gateway-ssh.md).
//
//   keys.js     the one ed25519 key of this server: create, renew (rotation), revoke; private half in the vault
//   gateway.js  the switch per gateway, features.ssh of the config pull, the host key pinned from the heartbeat
//   access.js   the narrow core access to the terminal: administrators, re-authentication, tickets, log
//   manual.js   Docker / Synology: put the line in once with a password (never automatic)
//   lines.js    where else a line of the key stands (core_key_lines): devices, agents, Docker/Synology
//   coreKey.js  the key in the plugin „Fernzugriff“ (gc.remote version 11, the reference gc:server)
//   forPlugin.js the gateways for the plugin: list, a core ticket with every rule (gc.remote.gatewaySsh.*)
//   rotation.js „Schlüssel wechseln“ over every line: the job, the end (automatic or with a warning list)
//   hooks.js    gatewaySshChanged / coreKeyChanged to the plugins

module.exports = {
  keys: require('./keys'),
  gateway: require('./gateway'),
  access: require('./access'),
  manual: require('./manual'),
  lines: require('./lines'),
  coreKey: require('./coreKey'),
  forPlugin: require('./forPlugin'),
  rotation: require('./rotation'),
  hooks: require('./hooks'),
};
