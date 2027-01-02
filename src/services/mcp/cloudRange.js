'use strict';

// The addresses Anthropic publishes for connectors (platform.claude.com/docs/en/api/ip-addresses). Everybody who uses Claude
// comes from them: one more barrier, never the one that protects. Asked in the web server and again in routes/mcpCloud.js.

const { BlockList, isIPv4 } = require('node:net');
const doors = require('../../utils/doors');

const RANGES = Object.freeze(['160.79.104.0/21', '153.61.216.0/21']);
const list = new BlockList();
for (const r of RANGES) { const [net, bits] = r.split('/'); list.addSubnet(net, Number(bits), 'ipv4'); }
/** ip: who is really connected (utils/doors.js sender); null: nobody can say, so no. */
const fromClaude = (ip) => typeof ip === 'string' && isIPv4(ip) && list.check(ip, 'ipv4');

/** A request Claude sends under the name of its own: the web server says both (utils/doors.js). */
const isClaude = (req) => (req.headers || {})[doors.CLOUD.toLowerCase()] !== undefined && fromClaude(doors.sender(req));

module.exports = { RANGES, fromClaude, isClaude };
