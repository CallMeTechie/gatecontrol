'use strict';

// The real sftp-server of OpenSSH without sshd: it speaks on stdin/stdout. GC_TEST_SFTP=required (CI) fails without
// it, GC_TEST_SFTP_SERVER names another binary.

const fs = require('node:fs');
const { spawn } = require('node:child_process');
const { Duplex } = require('node:stream');

const PATHS = [process.env.GC_TEST_SFTP_SERVER, '/usr/lib/openssh/sftp-server', '/usr/lib/ssh/sftp-server', '/usr/libexec/openssh/sftp-server', '/usr/libexec/sftp-server'];
const bin = PATHS.find((p) => p && fs.existsSync(p)) || null;
if (!bin && process.env.GC_TEST_SFTP === 'required') throw new Error('sftp-server of OpenSSH not found (GC_TEST_SFTP=required)');

/** Start it → { stream, child } — stream like the channel of ssh2. */
function start({ cwd, args = [] } = {}) {
  const child = spawn(bin, args, { cwd, stdio: ['pipe', 'pipe', 'ignore'] });
  child.stdin.on('error', () => {});
  const stream = Duplex.from({ writable: child.stdin, readable: child.stdout });
  stream.on('error', () => {});
  return { stream, child };
}

module.exports = { bin, start, skip: bin ? false : 'no sftp-server on this computer' };
