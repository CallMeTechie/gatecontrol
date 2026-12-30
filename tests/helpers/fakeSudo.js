'use strict';

// A script that plays sudo for the file area; nothing gets other rights through it. $RIGHT is the password.
// What the two sudo print was measured (docs/feature-ssh-files.md). $MODE: which one, and what happens. Every line that
// is read goes to $SEEN; `drop` keeps the question open.
const SUDO = `#!/bin/sh
RAW=$SUDO_PROMPT
while [ "$1" != "--" ]; do [ "$1" = "-p" ] && { RAW=$2; EVERY=1; shift; }; [ "$1" = "-n" ] && N=1; shift; done; shift
P=$(printf '%s' "$RAW" | sed 's/%%/%/g')
# a question that is not "Password:": the classic sudo puts the prompt of -p in its place, never the one of SUDO_PROMPT
code() { [ -n "$EVERY" ] && say '%s' "$P" || say 'Verification code: '; }
get() { IFS= read -r x || exit 1; printf '%s\\n' "$x" >> "$SEEN"; }
say() { printf "$@" >&2; }
[ "$MODE" = free ] && exec "$@"
[ "$MODE" = hang ] && exec sleep 30
[ "$MODE" = tty ] && { say 'sudo: sorry, you must have a tty to run sudo\\n'; exit 1; }
[ "$MODE" = odd ] && { say 'sudo: something new\\n'; exit 1; }
[ "$MODE" = locked ] && { say 'Sorry, try again.\\nsudo: 3 incorrect password attempts\\n'; exit 1; }
[ "$MODE" = lockedtext ] && { say 'The account is locked due to 3 failed logins.\\n'; exit 1; }
[ "$MODE" = rsnone ] && { say "sudo: I'm sorry x. I'm afraid I can't do that.\\n"; exit 1; }
case $MODE in rs*)
  [ -n "$N" ] && { say 'sudo: interactive authentication is required\\n'; exit 1; }
  case $MODE in
    rsold) P=$RAW;;
    rsoldcode) say '[sudo: %s] Verification code: ' "$RAW"; get; exit 1;;
    rsotp) say '[sudo: %s] OTP Password: ' "$P"; get; exit 1;;
    rscode) say '[sudo: %s] Verification code: ' "$P"; get; exit 1;;
    rsnew) say '[sudo: %s] Password: ' "$P"; get; say '\\n[sudo: %s] New password: ' "$P"; get; exit 1;;
    rsslow) say '[sudo: %s' "$P"; sleep 0.2; say '] Verification code: '; get; exit 1;;
    rsonce) say '[sudo: %s] Password: ' "$P"; get; say '\\nsudo: PAM error: Permission denied\\n'; exit 1;;
  esac
  say '[sudo: %s] Password: ' "$P"; get
  [ "$x" = "$RIGHT" ] && { say '\\n'; exec "$@"; }
  say '\\nsudo: Authentication failed, try again.\\n[sudo: %s] Password: ' "$P"; get; exit 1;;
esac
[ -n "$N" ] && { say 'sudo: a password is required\\n'; exit 1; }
[ "$MODE" = other ] && { code; get; exit 1; }
[ "$MODE" = otp ] && { say 'One-time password (OATH) for x: '; get; exit 1; }
[ "$MODE" = otp2 ] && { say 'OTP Password: '; get; exit 1; }
[ "$MODE" = own ] && { say '[sudo: authenticate] Password: '; get; exit 1; }
[ "$MODE" = slow ] && { say '%s' "$(printf '%s' "$P" | cut -c1-20)"; sleep 0.2; say '%s' "$(printf '%s' "$P" | cut -c21-)"; } || say '%s' "$P"
get
case $MODE in
  drop) exec sleep 30;;
  none) say 'x is not in the sudoers file.\\n'; exit 1;;
  limited) say "Sorry, user x is not allowed to execute '/bin/sh' as root on y.\\n"; exit 1;;
  code) say '\\n'; code; get; exit 1;;
  insult) say 'Das war wohl nichts.\\n%s' "$P"; get; exit 1;;
esac
[ "$x" = "$RIGHT" ] && exec "$@"
say 'Sorry, try again.\\n%s' "$P"; get; exit 1
`;

module.exports = { SUDO };
