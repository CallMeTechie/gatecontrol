#!/usr/bin/env node
'use strict';
// CI drift check: byte-compares each vendored template against the upstream
// gatecontrol-gateway release at the tag pinned in VENDORED.md.
// gatecontrol-gateway is a private repository: the files come from the GitHub
// contents API with the token in GATECONTROL_READ_TOKEN (fine-grained PAT,
// Contents: Read). Without the token the check fails — it is never skipped.
// Exits 1 on any mismatch, fetch error, non-200 response or missing token.
// Exits 0 when all files match (prints count + tag).

const https = require('node:https');
const fs = require('node:fs');
const path = require('node:path');

const VENDORED_MD = path.join(__dirname, '..', 'src', 'services', 'gatewaySetup', 'templates', 'VENDORED.md');
const TEMPLATES_DIR = path.join(__dirname, '..', 'src', 'services', 'gatewaySetup', 'templates');

// Files to check: local path relative to templates/ → upstream path relative to deploy/
const VENDORED_FILES = [
  { local: 'update.sh', upstream: 'update.sh' },
];

function parseTag(md) {
  const m = md.match(/^\s*-\s+tag:\s*(\S+)\s*$/m);
  if (!m) throw new Error('Could not find "- tag: <version>" line in VENDORED.md');
  return m[1];
}

const TOKEN_VAR = 'GATECONTROL_READ_TOKEN';

function readToken() {
  const token = (process.env.GATECONTROL_READ_TOKEN || '').trim();
  if (!token) {
    throw new Error(
      `${TOKEN_VAR} is not set. gatecontrol-gateway is a private repository; ` +
      `set ${TOKEN_VAR} to a fine-grained token with "Contents: Read" on CallMeTechie/gatecontrol-gateway ` +
      '(in CI: the Actions secret of the same name, for Dependabot PRs also as a Dependabot secret).'
    );
  }
  return token;
}

function contentsUrl(tag, upstream) {
  return `https://api.github.com/repos/CallMeTechie/gatecontrol-gateway/contents/deploy/${upstream}?ref=${encodeURIComponent(tag)}`;
}

function fetchRaw(url, token) {
  return new Promise((resolve, reject) => {
    const headers = {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github.raw',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'gatecontrol-vendored-check',
    };
    https.get(url, { headers }, (res) => {
      if (res.statusCode !== 200) {
        res.resume();
        const hint = (res.statusCode === 401 || res.statusCode === 403 || res.statusCode === 404)
          ? ` (check that ${TOKEN_VAR} is valid and has "Contents: Read" on gatecontrol-gateway)`
          : '';
        reject(new Error(`HTTP ${res.statusCode} for ${url}${hint}`));
        return;
      }
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve(Buffer.concat(chunks)));
      res.on('error', reject);
    }).on('error', reject);
  });
}

async function main() {
  let vendoredMd;
  try {
    vendoredMd = fs.readFileSync(VENDORED_MD, 'utf8');
  } catch (e) {
    console.error(`ERROR: Cannot read VENDORED.md: ${e.message}`);
    process.exit(1);
  }

  let tag;
  try {
    tag = parseTag(vendoredMd);
  } catch (e) {
    console.error(`ERROR: ${e.message}`);
    process.exit(1);
  }

  let token;
  try {
    token = readToken();
  } catch (e) {
    console.error(`ERROR: ${e.message}`);
    process.exit(1);
  }

  console.log(`Checking ${VENDORED_FILES.length} vendored files against gatecontrol-gateway@${tag}…`);

  let failed = false;

  for (const { local, upstream } of VENDORED_FILES) {
    const localPath = path.join(TEMPLATES_DIR, local);
    const url = contentsUrl(tag, upstream);

    let localBuf;
    try {
      localBuf = fs.readFileSync(localPath);
    } catch (e) {
      console.error(`FAIL [${local}]: Cannot read local file: ${e.message}`);
      failed = true;
      continue;
    }

    let remoteBuf;
    try {
      remoteBuf = await fetchRaw(url, token);
    } catch (e) {
      console.error(`FAIL [${local}]: Fetch error (${url}): ${e.message}`);
      failed = true;
      continue;
    }

    if (!localBuf.equals(remoteBuf)) {
      console.error(`FAIL [${local}]: Content mismatch vs gatecontrol-gateway@${tag}/deploy/${upstream}`);
      console.error(`  local  bytes: ${localBuf.length}`);
      console.error(`  remote bytes: ${remoteBuf.length}`);
      failed = true;
    } else {
      console.log(`  OK  ${local}`);
    }
  }

  // Local vendored copy: server update.sh must equal the repo-root update.sh.
  // (No upstream URL — this script lives in this repo, so compare on disk.)
  try {
    const rootSh = fs.readFileSync(path.join(__dirname, '..', 'update.sh'));
    const vendSh = fs.readFileSync(path.join(__dirname, '..', 'src/services/systemSetup/templates/update.sh'));
    if (!rootSh.equals(vendSh)) {
      console.error('DRIFT: src/services/systemSetup/templates/update.sh != repo-root update.sh');
      failed = true;
    } else {
      console.log('  OK  src/services/systemSetup/templates/update.sh == repo-root update.sh');
    }
  } catch (e) {
    console.error(`DRIFT: cannot compare server update.sh: ${e.message}`);
    failed = true;
  }

  if (failed) {
    console.error(`\nVendored template drift detected — update local copies or bump the tag in VENDORED.md.`);
    process.exit(1);
  }

  console.log(`\nOK: ${VENDORED_FILES.length} vendored files match gatecontrol-gateway@${tag}`);
}

main().catch((e) => {
  console.error(`ERROR: Unexpected error: ${e.message}`);
  process.exit(1);
});
