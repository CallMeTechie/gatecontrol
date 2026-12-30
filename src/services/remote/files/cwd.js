'use strict';

// Where the person works right now (docs/feature-ssh-files.md): the folder of the active pane of their tmux session,
// also while a program such as Claude Code runs in it. Without tmux only the connection of the terminal itself could
// tell (the shell is its child) — shellCwd on the client of the terminal.

const { execOnce, TMUX_NAME_RE } = require('../term');

const MARK = 'GC-CWD ';

function pathOf(out) {
  // the mark keeps a greeting of a start file apart
  const line = out.split('\n').find((l) => l.startsWith(MARK + '/'));
  return line && line.length <= 4096 ? line.slice(MARK.length) : null;
}

/** The folder of tmux session `name` → an absolute path or null. */
async function tmuxCwd(client, name) {
  if (typeof name !== 'string' || !TMUX_NAME_RE.test(name)) return null;
  // "=name:" the session of exactly this name
  return pathOf((await execOnce(client, `tmux display-message -p -t '=${name}:' '${MARK}#{pane_current_path}'`, { maxBytes: 16384, timeoutMs: 5000 })).out);
}

/** The folder of the shell of this very connection → an absolute path or null (Linux only). */
async function shellCwd(client) {
  // the siblings of this command are the shells of the same sshd process
  const cmd = `for p in $(ps -o pid= --ppid $PPID 2>/dev/null); do [ "$p" = $$ ] || { printf "${MARK}"; readlink /proc/$p/cwd; }; done`;
  return pathOf((await execOnce(client, `/bin/sh -c '${cmd}'`, { maxBytes: 16384, timeoutMs: 5000 })).out);
}

module.exports = { tmuxCwd, shellCwd };
