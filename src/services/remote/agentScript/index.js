'use strict';

// The set-up script of the Linux agent and the one line that runs it:
//
//   wget -qO- https://<GC_BASE_URL>/agent.sh | GC_CODE=<code> sh -s -- [options]
//
//   script()                                                        → { body, etag } | null
//   installer({ code, account?, name?, ssh?, tmux?, desktop?, open? }) → { url, wget, curl } | null
//   agent()                                                         → { version, url, wget, curl } | null   the line without a code
//
// agent.sh is a fixed file. The only thing filled in is the origin of GC_BASE_URL — a setting, never something of
// a request — and only when it is a plain https origin; without one there is no script (null, GET /agent.sh → 404).
//
// Trust: the computer already trusts this server (TLS), it hands itself over to it. agent.sh names one release of
// gatecontrol-linux-agent and the SHA-256 of its SHA256SUMS, SHA256SUMS the packages: a package exchanged at GitHub
// does not install. The pin is raised with scripts/bump-linux-agent.js after a release of the agent.
//
// installer() is the one place that builds the line: gc.remote.enrollment.installer (plugin „Fernzugriff“) and the
// core itself. The code stands in front of `sh` as a variable of its environment: not part of the address (access logs) and
// not an argument (every account of the computer can read those of all programs, /proc/<pid>/cmdline).

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const FILE = path.join(__dirname, 'agent.sh');
const PLACEHOLDER = '@@SERVER@@';
const ORIGIN_RE = /^https:\/\/[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?(?::\d{1,5})?$/;
const CODE_RE = /^[0-9A-F]{4}(?:-[0-9A-F]{4}){3}$/;
const ACCOUNT_RE = /^[a-z_][a-z0-9_-]{0,31}$/; // the rule of the agent (internal/sshkeys ValidName)
const DEFAULT_ACCOUNT = 'gcwartung';

class InstallerError extends Error {
  constructor(message) { super(message); this.code = 'invalid'; }
}

let cached = null; // { origin, body, etag }

/** The https origin of GC_BASE_URL, or null. */
function origin() {
  const config = require('../../../../config/default');
  let o;
  try { o = new URL(config.app.baseUrl).origin; } catch { return null; }
  return ORIGIN_RE.test(o) ? o : null;
}

function script() {
  const o = origin();
  if (!o) return null;
  if (!cached || cached.origin !== o) {
    const body = fs.readFileSync(FILE, 'utf8').replace(PLACEHOLDER, () => o);
    cached = { origin: o, body, etag: '"' + crypto.createHash('sha256').update(body).digest('hex').slice(0, 32) + '"' };
  }
  return { body: cached.body, etag: cached.etag };
}

/** One word of the shell: plain when it is safe, else in single quotes. */
function word(s) {
  return /^[A-Za-z0-9._:/@%+=,-]+$/.test(s) ? s : "'" + s.replace(/'/g, "'\\''") + "'";
}

/**
 * account: an existing account of the computer; left out or „gcwartung“: the script makes that one (no password, no
 * administrator rights). ssh, tmux: on unless false; desktop, open: off unless true.
 */
function installer(a) {
  const x = a && typeof a === 'object' ? a : {};
  const o = origin();
  if (!o) return null;
  if (typeof x.code !== 'string' || !CODE_RE.test(x.code)) throw new InstallerError('code: XXXX-XXXX-XXXX-XXXX');
  const args = [];
  const ssh = x.ssh !== false;
  if (!ssh && x.desktop !== true) throw new InstallerError('ssh or desktop');
  if (ssh && x.account != null && x.account !== DEFAULT_ACCOUNT) {
    if (typeof x.account !== 'string' || !ACCOUNT_RE.test(x.account) || x.account === 'root' || x.account === 'gatecontrol') throw new InstallerError('account: a name of the computer, never root');
    args.push('--user', x.account);
  }
  if (x.name != null && x.name !== '') {
    // eslint-disable-next-line no-control-regex
    if (typeof x.name !== 'string' || x.name.length > 100 || /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(x.name)) throw new InstallerError('name: at most 100 characters, one line');
    args.push('--name', word(x.name));
  }
  if (!ssh) args.push('--no-ssh');
  else if (x.tmux === false) args.push('--no-tmux');
  if (x.desktop === true) args.push('--desktop');
  if (x.open === true) args.push('--open');
  const url = o + '/agent.sh';
  const run = [' | GC_CODE=' + x.code + ' sh -s --', ...args].join(' ');
  return { url, wget: 'wget -qO- ' + url + run, curl: 'curl -fsSL ' + url + run };
}

/**
 * The agent agent.sh installs, and the line without a code: on a computer that is connected already it updates the agent, on a new one
 * it shows a code for an administrator. null without a plain https address.
 */
function agent() {
  const s = script();
  if (!s) return null;
  const url = origin() + '/agent.sh';
  return { version: /^version='(\d+\.\d+\.\d+)'$/m.exec(s.body)[1], url, wget: 'wget -qO- ' + url + ' | sh', curl: 'curl -fsSL ' + url + ' | sh' };
}

module.exports = { script, installer, agent, origin, InstallerError, DEFAULT_ACCOUNT, FILE };
