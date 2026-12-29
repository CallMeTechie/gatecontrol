#!/usr/bin/env node
'use strict';

/**
 * Raise the release of gatecontrol-linux-agent that GET /agent.sh installs:
 *
 *   node scripts/bump-linux-agent.js 1.2.0
 *
 * Downloads SHA256SUMS of the release and writes the version and the SHA-256 of that file into
 * src/services/remote/agentScript/agent.sh. From then on this repository vouches for the packages — look at the
 * release before you commit. Commit it as a fix, so that a release of GateControl brings it to the servers.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const FILE = path.join(__dirname, '..', 'src', 'services', 'remote', 'agentScript', 'agent.sh');
// what agent.sh installs, by the names it asks for
const NEEDED = ['gatecontrol-agent_amd64.deb', 'gatecontrol-agent_arm64.deb', 'gatecontrol-agent_armhf.deb', 'gatecontrol-agent_x86_64.pkg.tar.zst',
  'gatecontrol-agent_aarch64.pkg.tar.zst', 'gatecontrol-agent_x86_64.rpm', 'gatecontrol-agent_aarch64.rpm'];

/** The text of agent.sh with another pin (tests). */
function pinned(text, version, sums) {
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error('version: X.Y.Z');
  const names = new Set(sums.split('\n').map((l) => (/^[0-9a-f]{64} {2}(\S+)$/.exec(l) || [])[1]).filter(Boolean));
  const missing = NEEDED.filter((n) => !names.has(n));
  if (missing.length) throw new Error('SHA256SUMS names no ' + missing.join(', '));
  const hash = crypto.createHash('sha256').update(sums).digest('hex');
  const out = text.replace(/^version='[^']*'$/m, `version='${version}'`).replace(/^sums='[^']*'$/m, `sums='${hash}'`);
  if (!out.includes(`\nversion='${version}'\n`) || !out.includes(`\nsums='${hash}'\n`)) throw new Error('agent.sh has no version= and sums= lines');
  return out;
}

async function main() {
  const version = String(process.argv[2] || '').replace(/^v/, '');
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error('usage: node scripts/bump-linux-agent.js X.Y.Z');
  const r = await fetch(`https://github.com/CallMeTechie/gatecontrol-linux-agent/releases/download/v${version}/SHA256SUMS`);
  if (!r.ok) throw new Error(`SHA256SUMS of v${version}: HTTP ${r.status}`);
  fs.writeFileSync(FILE, pinned(fs.readFileSync(FILE, 'utf8'), version, await r.text()));
  console.log(`agent.sh installs gatecontrol-agent ${version} now`);
}

if (require.main === module) main().catch((e) => { console.error(e.message); process.exit(1); });

module.exports = { pinned, NEEDED };
