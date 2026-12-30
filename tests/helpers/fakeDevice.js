'use strict';

// A device that exists only in memory, for tests of what must never happen to a real one (deleting /etc …): every
// path is a folder of root, and whatever would change something is only written down. No test sends such a request to
// the real sftp-server — it would run with the rights of whoever starts the tests.

const { SftpError } = require('../../src/services/remote/files/sftp');

function fakeDevice({ mountinfo = null } = {}) {
  const changes = [];
  const change = (what) => async (...a) => { changes.push([what, String(a[0])]); };
  return {
    closed: null,
    changes,
    has: () => true,
    realpath: async (p) => ({ raw: Buffer.from(p), name: String(p), utf8: true }),
    lstat: async () => ({ type: 'dir', uid: 0, gid: 0, mode: 0o40700 }),
    stat: async () => ({ type: 'dir', uid: 0, gid: 0, mode: 0o40755 }),
    space: async () => ({ free: 1e12, total: 1e12, readOnly: false, id: '1' }),
    ...Object.fromEntries(['mkdir', 'rmdir', 'unlink', 'rename', 'replace', 'setstat', 'fsetstat', 'write'].map((k) => [k, change(k)])),
    openFile: async (p, how) => { if (how === 'read' && mountinfo && String(p) === '/proc/self/mountinfo') return 'm'; if (how === 'read') throw new SftpError('not_found'); changes.push(['openFile', String(p)]); return 'h'; },
    contents: async function* () { yield Buffer.from(mountinfo); },
    closeHandle: async () => {},
    onClosed: () => () => {},
    close() {},
  };
}

module.exports = { fakeDevice };
