'use strict';

// Which installation this is, for the apps (docs/feature-installation.md): what they keep belongs to it, not to the address. It stays
// the same with a backup, also on another server, and is another one on a server that was set up anew.

const crypto = require('node:crypto');
const logger = require('../utils/logger');

const KEY = 'plugins.install_secret';
const TEXT = 'gc-client-installation';
let told = false;

/** 64 characters, or null when it cannot be read or stored. The secret itself never leaves the server. */
function clientId() {
  try { return crypto.createHmac('sha256', require('./plugins/licensing').installSecret()).update(TEXT).digest('hex'); } catch (err) {
    if (!told) logger.warn({ err: err.message }, 'installation: cannot be told, the apps go on without it');
    told = true;
    return null;
  }
}

/** For the answer to a signed-in device: { installation } or nothing at all. */
function forDevice(req) {
  const id = req.tokenAuth === true ? clientId() : null;
  return id ? { installation: id } : {};
}

module.exports = { clientId, forDevice, KEY };
