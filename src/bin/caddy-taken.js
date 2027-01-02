#!/usr/bin/env node
'use strict';

// For scripts/caddy-start.sh, while Caddy does not run: the ports of its configuration that another program of this server has, like
// „443,53/udp“; nothing when all are free or it cannot be said. It only reads, it opens none.
//
// Usage: node caddy-taken.js <configuration> (the exported JSON; for a Caddyfile the two ports of a web server)

const fs = require('node:fs');

const file = process.argv[2] || '';
let config = { apps: { http: { servers: { web: { listen: [':80', ':443'] } } } } };
if (file.endsWith('.json')) { try { config = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* as for a Caddyfile */ } }
console.log(require('../utils/listenPorts').taken(config).join(','));
