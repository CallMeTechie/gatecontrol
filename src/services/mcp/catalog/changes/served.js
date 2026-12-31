'use strict';

const { McpError } = require('../../errors');

/**
 * The endpoints say „done“ when it is stored, also when the web server could not be asked. Here it has to have it, else the
 * step is no „done“ (not_served): the old state may still hold. caddySync.js goes on trying by itself.
 */
module.exports = async function served() {
  if (await require('../../../caddySync').syncUntilDone('claude')) return;
  // the web server of another GateControl: nobody tries on there, and the person has to hear that it never gets there from here
  throw new McpError(require('../../../caddyConfig').isForeign() ? 'other_web_server' : 'not_served');
};
