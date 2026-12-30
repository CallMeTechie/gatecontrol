'use strict';

// A script that plays sudo for the file area; nothing gets other rights through it. $MODE says how it behaves, $RIGHT is
// the password, every one that was typed is added to $SEEN.

// what sudo does: -p <prompt> on stderr, a line from stdin, 'try again' and the prompt once more when wrong
const SUDO = `#!/bin/sh
while [ "$1" != "--" ]; do [ "$1" = "-p" ] && { P=$2; shift; }; [ "$1" = "-n" ] && N=1; shift; done; shift
[ -n "$N" ] && [ "$MODE" != free ] && [ "$MODE" != tty ] && [ "$MODE" != hang ] && { echo "sudo: a password is required" >&2; exit 1; }
case $MODE in
  free) exec "$@";;
  none) printf '%s' "$P" >&2; read -r x; echo "x is not in the sudoers file." >&2; exit 1;;
  limited) printf '%s' "$P" >&2; read -r x; echo "Sorry, user x is not allowed to execute '/bin/sh' as root on y." >&2; exit 1;;
  tty) echo "sudo: sorry, you must have a tty to run sudo" >&2; exit 1;;
  code) printf '%s' "$P" >&2; read -r x; printf '%s' "$P" >&2; read -r x; exit 1;;
  hang) sleep 30;;
esac
printf '%s' "$P" >&2
IFS= read -r x
printf '%s\\n' "$x" >> "$SEEN"
if [ "$x" = "$RIGHT" ]; then exec "$@"; fi
echo "Sorry, try again." >&2; printf '%s' "$P" >&2; IFS= read -r x; exit 1
`;

module.exports = { SUDO };
