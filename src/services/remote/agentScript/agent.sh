#!/bin/sh
# GateControl: connects this Linux computer to remote access ("Fernzugriff") with one line:
#
#   wget -qO- https://<your GateControl>/agent.sh | sh                          confirm it with the phone
#   wget -qO- https://<your GateControl>/agent.sh | GC_CODE=<code> sh -s --     with a code from GateControl
#
# Without a code it does 1, 2 and the installation of gatecontrol-agent, and hands over to `gatecontrol-agent setup`: that shows a
# code and a QR code, an administrator confirms in GateControl, and only then anything else is done.
#
# On a computer that is connected to this GateControl already, the line without a code updates the agent and changes nothing else: it
# asks nothing, the sign-in and the shares stay.
#
# What it does with a code, in this order:
#   1. checks the system (nothing is changed until all checks passed)
#   2. downloads the package gatecontrol-agent and verifies it: "sums" below is the SHA-256 of the
#      release's SHA256SUMS, SHA256SUMS names the package. Both values are part of GateControl, so
#      a package exchanged at the download place is refused.
#   3. installs what is missing: nftables, openssh-server, tmux, gatecontrol-agent. Where SSH was off it goes on only when
#      nobody can sign in with a password, and off again when signing in at GateControl does not work
#   4. redeems the code and shares SSH for one account (default: gcwartung, no password, no sudo)
# It never shares root, never changes the default route or DNS, and stops at the first error.
#
# Options: --user ACCOUNT   an existing account instead of gcwartung (without a code: instead of the one that called sudo)
#          --name NAME      name of the device (default: the host name)
#          --no-tmux  --no-ssh  --desktop  --open (permitted people connect without a code)
#          --code-stdin     read the code from standard input
# The code is no argument, because every account of a computer can read the arguments of all programs. Run it again at any time
# with a new code. With --no-ssh or --open and without a code it asks for one.
#
# The braces make the shell read the whole file before it runs anything: a download that breaks
# off is a syntax error, never half a set-up.
{
set -eu
# the code first, and out of the environment before any other program starts
unset code
code=${GC_CODE:-}
unset GC_CODE
PATH=/usr/sbin:/usr/bin:/sbin:/bin
export PATH

server='@@SERVER@@'
version='1.6.0'
sums='79f14f5b03756e0c20da00cfc1baad311aff1cd9b466af823524dcec46e7ac56'
release="https://github.com/CallMeTechie/gatecontrol-linux-agent/releases/download/v$version"
agent_json=/etc/gatecontrol-agent/agent.json
sshd_dropin=/etc/ssh/sshd_config.d/01-gatecontrol.conf

lang=en
case ${LC_ALL:-${LC_MESSAGES:-${LANG:-}}} in de* | DE*) lang=de ;; esac

# t <German> <English>
t() { if [ "$lang" = de ]; then printf '%s\n' "$1"; else printf '%s\n' "$2"; fi; }
step() { printf '==> '; t "$@"; }
warn() { t "Hinweis: $1" "Note: $2" >&2; }
die() { t "Abgebrochen: $1" "Stopped: $2" >&2; exit 1; }
usage() { die 'Aufruf: [GC_CODE=<code>] sh -s -- [--user KONTO] [--name NAME] [--no-tmux] [--no-ssh] [--desktop] [--open]' \
  'Usage: [GC_CODE=<code>] sh -s -- [--user ACCOUNT] [--name NAME] [--no-tmux] [--no-ssh] [--desktop] [--open]'; }
have() { command -v "$1" >/dev/null 2>&1; }

# fetch <https url> <file>
fetch() {
  if have curl; then curl -fsSL --proto '=https' --connect-timeout 20 --retry 2 -o "$2" "$1"
  elif have wget; then wget -q --tries=3 --timeout=20 -O "$2" "$1"
  else die 'Weder wget noch curl ist installiert (Debian: apt-get install wget).' 'Neither wget nor curl is installed (Debian: apt-get install wget).'; fi
}

# quiet <command …>: the output only when it fails
quiet() {
  "$@" >"$tmp/log" 2>&1 </dev/null && return 0
  tail -n 25 "$tmp/log" >&2
  return 1
}

# at_least <version> <minimum>
at_least() { [ "$(printf '%s\n%s\n' "$1" "$2" | sort -V | head -n 1)" = "$2" ]; }

ask_code() {
  t 'Code aus GateControl:' 'Code from GateControl:' >/dev/tty
  IFS= read -r code </dev/tty || true
}

check_code() {
  case $code in
    ????-????-????-????) ;;
    *) die 'Der Code fehlt oder ist unvollständig. Er sieht so aus: 7F3A-91C2-0B5D-E448' 'The code is missing or incomplete. It looks like this: 7F3A-91C2-0B5D-E448' ;;
  esac
  case $code in
    *[!0123456789ABCDEFabcdef-]*) die 'Der Code enthält falsche Zeichen (nur 0–9 und A–F).' 'The code has wrong characters (only 0–9 and A–F).' ;;
  esac
}

read_arguments() {
  user='' name='' ssh=yes tmux=yes desktop='' open='' code_stdin='' console=''
  while [ $# -gt 0 ]; do
    case $1 in
      --user) [ $# -gt 1 ] || usage; user=$2; [ -n "$user" ] || usage; shift ;;
      --name) [ $# -gt 1 ] || usage; name=$2; [ -n "$name" ] || usage; shift ;;
      --no-ssh) ssh='' ;;
      --no-tmux) tmux='' ;;
      --desktop) desktop=yes ;;
      --open) open=yes ;;
      --code-stdin) code_stdin=yes ;;
      *) usage ;;
    esac
    shift
  done
  [ -n "$ssh$desktop" ] || usage
  if [ -n "$code_stdin" ]; then
    IFS= read -r code || true
  elif [ -z "$code" ] && (: </dev/tty) 2>/dev/null; then
    # confirmed in GateControl instead (these two are chosen there, or need a code)
    if [ -n "$ssh" ] && [ -z "$open" ]; then console=yes; else ask_code; fi
  fi
  [ -n "$console" ] || check_code
  case $user in
    root | gatecontrol) die "Das Konto $user kann nicht freigegeben werden." "The account $user cannot be shared." ;;
    [!abcdefghijklmnopqrstuvwxyz_]* | *[!abcdefghijklmnopqrstuvwxyz0123456789_-]*)
      die 'Ungültiger Kontoname (klein, a–z, 0–9, _ und -).' 'Invalid account name (lower case, a–z, 0–9, _ and -).' ;;
  esac
  [ "${#user}" -le 32 ] || die 'Der Kontoname ist zu lang.' 'The account name is too long.'
  # (100 characters; dash counts bytes, up to four each)
  if [ "${#name}" -gt 400 ] || [ "$(printf '%s' "$name" | tr -d '[:cntrl:]')" != "$name" ]; then
    die 'Ungültiger Gerätename.' 'Invalid device name.'
  fi
}

# Not root: the same script once more through sudo. The code goes through standard input, because
# sudo writes the arguments into the system log.
through_sudo() {
  have sudo || die 'Dafür braucht es root. Melde dich mit „su -“ als root an und füge die Zeile noch einmal ein.' \
    'This needs root. Become root with "su -" and paste the line again.'
  step 'Weiter mit sudo (es fragt vielleicht nach deinem Passwort)' 'Continuing with sudo (it may ask for your password)'
  sudo true || die 'Dein Konto darf hier kein sudo. Melde dich mit „su -“ als root an und füge die Zeile noch einmal ein.' \
    'Your account may not use sudo here. Become root with "su -" and paste the line again.'
  fetch "$server/agent.sh" "$tmp/agent.sh" || die "GateControl ist nicht erreichbar: $server" "GateControl cannot be reached: $server"
  set --
  [ -n "$console" ] || set -- --code-stdin
  [ -z "$user" ] || set -- "$@" --user "$user"
  [ -z "$name" ] || set -- "$@" --name "$name"
  [ -n "$ssh" ] || set -- "$@" --no-ssh
  [ -n "$tmux" ] || set -- "$@" --no-tmux
  [ -z "$desktop" ] || set -- "$@" --desktop
  [ -z "$open" ] || set -- "$@" --open
  if [ -n "$console" ]; then sudo sh "$tmp/agent.sh" "$@" </dev/null; else printf '%s\n' "$code" | sudo sh "$tmp/agent.sh" "$@"; fi
}

# → family (deb | arch | rpm) and file (the package of this system)
check_system() {
  id='' ver=''
  if [ -r /etc/os-release ]; then
    # shellcheck source=/dev/null
    id=$(. /etc/os-release && printf '%s' "${ID:-}")
    # shellcheck source=/dev/null
    ver=$(. /etc/os-release && printf '%s' "${VERSION_ID:-}")
  fi
  min=0
  case $id in
    debian | raspbian) family=deb min=12 ;;
    ubuntu) family=deb min=22.04 ;;
    arch | archarm | cachyos | endeavouros | manjaro) family=arch ;;
    fedora) family=rpm min=41 ;;
    *) die "Dieses System wird nicht unterstützt (${id:-unbekannt}). Es geht mit Debian ab 12, Ubuntu ab 22.04, Raspberry Pi OS ab 12, Arch und Fedora." \
      "This system is not supported (${id:-unknown}). Supported: Debian 12, Ubuntu 22.04, Raspberry Pi OS 12 or later, Arch and Fedora." ;;
  esac
  # Debian testing and Arch have no version number
  [ -z "$ver" ] || at_least "$ver" "$min" || die "$id $ver ist zu alt. Nötig ist mindestens $min." "$id $ver is too old. At least $min is needed."

  machine=$(uname -m)
  if [ "$family" = deb ]; then arch=$(dpkg --print-architecture); else arch=$machine; fi
  case $family-$arch-$machine in
    deb-armhf-armv6*) arch='' ;; # Raspberry Pi 1 and Zero
    deb-amd64-* | deb-arm64-* | deb-armhf-*) file="gatecontrol-agent_$arch.deb" ;;
    arch-x86_64-* | arch-aarch64-*) file="gatecontrol-agent_$arch.pkg.tar.zst" ;;
    rpm-x86_64-* | rpm-aarch64-*) file="gatecontrol-agent_$arch.rpm" ;;
    *) arch='' ;;
  esac
  [ -n "$arch" ] || die "Für diesen Prozessor gibt es kein Paket ($machine)." "There is no package for this processor ($machine)."

  [ -d /run/systemd/system ] || die 'Hier läuft kein systemd. Der Agent braucht es (Container und WSL ohne systemd gehen nicht).' \
    'systemd is not running here. The agent needs it (containers and WSL without systemd do not work).'
  wireguard_works || die 'Der Kernel kann hier kein WireGuard. Nach einem Kernel-Update hilft oft ein Neustart. In einem Container (LXC, OpenVZ) muss es der Hauptrechner bereitstellen.' \
    'The kernel has no WireGuard here. After a kernel update a restart often helps. In a container (LXC, OpenVZ) the host has to provide it.'

  known=''
  if [ -s /var/lib/gatecontrol-agent/token ] && [ -r "$agent_json" ]; then
    known=$(sed -n 's/^ *"server": *"\([^"]*\)".*/\1/p' "$agent_json" | head -n 1)
    [ "$known" = "$server" ] || die "Dieser Rechner ist schon mit einem anderen GateControl verbunden ($known). Erst abmelden: gatecontrol-agent unenroll" \
      "This computer is already connected to another GateControl ($known). Sign it off first: gatecontrol-agent unenroll"
  fi
  if [ -n "$ssh" ]; then
    # (the console makes gcwartung itself, and takes the account that called sudo when none is named)
    if [ -n "$user" ] && [ "$console$user" != yesgcwartung ]; then
      id -u "$user" >/dev/null 2>&1 || die "Das Konto $user gibt es hier nicht." "The account $user does not exist here."
    fi
    if id -u "${user:-gcwartung}" >/dev/null 2>&1; then
      [ "$(id -u "${user:-gcwartung}")" -ne 0 ] || die 'Dieses Konto ist root und kann nicht freigegeben werden.' 'This account is root and cannot be shared.'
      case " $(id -nG "${user:-gcwartung}") $(sudo_rights "${user:-gcwartung}") " in
        *' sudo '* | *' wheel '* | *' admin '* | *' docker '* | *' lxd '* | *' incus'* | *' libvirt '* | *' disk '* | *' shadow '* | *' root '*) warn "Das Konto ${user:-gcwartung} hat Administratorrechte. Sie gelten auch im Fernzugriff." \
          "The account ${user:-gcwartung} has administrator rights. They apply in remote access too." ;;
      esac
    fi
  fi
}

# "sudo" when a rule of sudoers gives the account anything
sudo_rights() { ! have sudo || ! LC_ALL=C sudo -n -l -U "$1" 2>/dev/null </dev/null | grep -q ' may run ' || echo sudo; }

wireguard_works() {
  if have ip; then
    ip link delete gc-wgtest >/dev/null 2>&1 || true
    ip link add gc-wgtest type wireguard >/dev/null 2>&1 || return 1
    ip link delete gc-wgtest >/dev/null 2>&1 || true
  else
    [ -d /sys/module/wireguard ] || modprobe -q wireguard 2>/dev/null
  fi
}

# The package, verified, in $tmp — or nothing when this version (or a newer one) is installed.
download_agent() {
  package='' installed=''
  if have gatecontrol-agent; then
    installed=$(gatecontrol-agent version | sed 's/.* //')
    if at_least "$installed" "$version"; then return 0; fi
    [ -z "$console" ] || [ -n "$known" ] || step "gatecontrol-agent $installed ist installiert und zu alt dafür, er wird aktualisiert" "gatecontrol-agent $installed is installed and too old for this, it is updated"
  fi
  step "Lade gatecontrol-agent $version" "Downloading gatecontrol-agent $version"
  for f in SHA256SUMS "$file"; do
    fetch "$release/$f" "$tmp/$f" ||
      die 'Der Download von github.com ist fehlgeschlagen. Hat der Rechner Internet?' 'The download from github.com failed. Is the computer online?'
  done
  (cd "$tmp" && printf '%s  SHA256SUMS\n' "$sums" | sha256sum -c --status - && grep "  $file\$" SHA256SUMS | sha256sum -c --status -) ||
    die 'Die Prüfsumme stimmt nicht. Das Paket wurde NICHT installiert.' 'The checksum does not match. The package was NOT installed.'
  package=$tmp/$file
}

install_packages() { # <package …>
  case $family in
    deb) quiet env DEBIAN_FRONTEND=noninteractive NEEDRESTART_SUSPEND=1 \
      apt-get install -y --no-install-recommends -o DPkg::Lock::Timeout=300 -o Dpkg::Options::=--force-confold "$@" ;;
    arch) case $1 in /*) quiet pacman -U --noconfirm "$@" ;; *) quiet pacman -S --needed --noconfirm "$@" ;; esac ;;
    rpm) quiet dnf install -y "$@" ;;
  esac || die 'Die Installation ist fehlgeschlagen, siehe oben. Danach die Zeile noch einmal einfügen.' 'The installation failed, see above. Then paste the line again.'
}

ssh_units='ssh.socket ssh.service sshd.socket sshd.service'

load_state() { systemctl show -p LoadState --value "$1" 2>/dev/null; }

# Only the rest of a removed package? Its units say not-found, also while one is still active (Ubuntu: ssh.socket, until the next start
# of the computer, with nothing behind it). Ubuntu 22.04 locks them instead and notes that it was the package.
left_over() { # <unit>
  case $(load_state "$1") in
    not-found) return 0 ;;
    masked) ! have sshd && [ -e "/var/lib/systemd/deb-systemd-helper-masked/$1" ] ;;
    *) return 1 ;;
  esac
}

# SSH that somebody may rely on, wherever its sshd and its unit come from. A service that runs always counts, also when its unit is
# gone: only a socket can be active with nothing behind it.
ssh_runs() {
  systemctl daemon-reload >/dev/null 2>&1 || true
  for unit in $ssh_units; do
    systemctl is-active --quiet "$unit" || continue
    case $unit in *.service) return 0 ;; esac
    [ "$(load_state "$unit")" != loaded ] || return 0
  done
  return 1
}

# Does systemd know a unit that starts it again?
ssh_installed() { for unit in $ssh_units; do [ "$(load_state "$unit")" != loaded ] || return 0; done; return 1; }

sshd_settings() {
  # (Ubuntu starts sshd on the first connection: its run directory may not exist yet. OpenSSH 10 writes "Port 22".)
  [ -d /run/sshd ] || mkdir -m 755 /run/sshd
  settings=$(sshd -T 2>"$tmp/sshd") && printf '%s\n' "$settings" | tr '[:upper:]' '[:lower:]'
}

# Does sshd refuse passwords for everybody? 0: yes. 1: no. 2: cannot be said — $why names the reason. Only plain settings are
# judged: a rule for certain people (Match), quotes, names with spaces or a service started in another way than the packages of
# the distributions do count as "cannot be said". Include is followed wherever it points (Fedora: /etc/crypto-policies).
ssh_keys_only() { # <unit>
  files='' count=0
  set -- "$1" /etc/ssh/sshd_config
  service=$1; shift
  while [ $# -gt 0 ]; do
    file=$1; shift
    why=$file
    case $file in *[[:space:]]*) return 2 ;; esac
    case "$files " in *" $file "*) continue ;; esac
    [ -f "$file" ] || continue # a pattern that matches nothing
    files="$files $file" count=$((count + 1))
    [ "$count" -le 200 ] || return 2
    ! grep -qE "^[^#]*[\"'\\\\]" "$file" || return 2
    ! grep -qiE '^[[:space:]]*match([[:space:]=]|$)' "$file" || { why="Match, $file"; return 2; }
    include=$(sed -n 's/^[[:space:]]*[Ii][Nn][Cc][Ll][Uu][Dd][Ee][[:space:]=]\{1,\}//p' "$file") || return 2
    set -f
    for word in $include; do
      case $word in /*) ;; *) word=/etc/ssh/$word ;; esac
      set +f
      # shellcheck disable=SC2086 # a pattern
      set -- "$@" $word
      set -f
    done
    set +f
  done
  why=/etc/ssh/sshd_config
  [ -n "$files" ] || return 2

  # the service as systemd will start it: sshd -D, the options from the usual files, and none in there
  if [ "$service" = ssh.socket ]; then
    why='ssh.socket'
    [ "$(systemctl show -p Accept --value ssh.socket) $(systemctl show -p Triggers --value ssh.socket)" = 'no ssh.service' ] || return 2
    service=ssh.service
  fi
  start=$(systemctl show -p ExecStart --value "$service" | sed -n 's/.*argv\[\]=\([^;]*[^; ]\) *;.*/\1/p')
  why="$service, ExecStart=$start"
  # shellcheck disable=SC2016 # the names stand there like this
  case $start in
    '/usr/sbin/sshd -D' | '/usr/bin/sshd -D' | '/usr/sbin/sshd -D $SSHD_OPTS' | '/usr/sbin/sshd -D $OPTIONS') ;;
    *) return 2 ;;
  esac
  why="$service, SSHD_OPTS / OPTIONS"
  for word in $(systemctl show -p Environment --value "$service"); do
    case $word in *OPT*=) ;; *OPT*) return 2 ;; esac # Fedora sets "OPTIONS="
  done
  for word in $(systemctl show -p EnvironmentFiles --value "$service"); do
    case $word in /etc/default/ssh | /etc/sysconfig/sshd | '(ignore_errors='*) ;; *) return 2 ;; esac
  done
  ! grep -qsE "^[[:space:]]*(SSHD_OPTS|OPTIONS)=[\"']*[^\"'[:space:]]" /etc/default/ssh /etc/sysconfig/sshd || return 2

  got=$(sshd_settings) || { why=$(head -n 1 "$tmp/sshd"); return 2; }
  why=$(printf '%s\n' "$got" | grep -xE '(password|kbdinteractive|challengeresponse|keyboardinteractive|skey)authentication yes' | head -n 1) || true
  [ -z "$why" ] || return 1
  printf '%s\n' "$got" | grep -qx 'passwordauthentication no' || { why='sshd -T'; return 2; }
}

ssh_unclear() { # $why
  die "SSH ist auf diesem Rechner aus und bleibt aus: Ob seine Einstellungen Passwörter zulassen, ließ sich nicht prüfen. Grund: $why. Prüfe sie als root (Befehl: sshd -t) oder schalte SSH bewusst selbst ein. Danach die Zeile noch einmal einfügen, der Code gilt noch." \
    "SSH is off on this computer and stays off: whether its settings allow passwords could not be checked. Reason: $why. Check them as root with \"sshd -t\" or switch SSH on yourself on purpose. Then paste the line again, the code is still good."
}

# Nobody could sign in over SSH so far. Until it was checked the service must not start either (the package starts it),
# and until the computer is signed in everything is taken back at the end (cleanup).
hold_ssh() {
  ssh_before='' ssh_left='' left_active=''
  for unit in $ssh_units; do
    if left_over "$unit"; then
      ssh_left="$ssh_left $unit"
      if systemctl is-active --quiet "$unit"; then left_active=yes; fi
    elif systemctl is-enabled --quiet "$unit" 2>/dev/null; then
      ssh_before="$ssh_before $unit"
      why=$unit
      have sshd || ssh_unclear # a server of somebody's own that is stopped right now
    fi
  done
  # a server under a name nobody knows, or something else: two do not fit, and the try alone would hurt it (/run/sshd goes with
  # the service that fails). 0016 0A: listens on port 22
  if [ -z "$left_active" ] && grep -qsE '^ *[0-9]+: [0-9A-F]+:0016 [0-9A-F]+:0000 0A ' /proc/net/tcp /proc/net/tcp6; then
    die 'Port 22 ist schon belegt, aber nicht von einem bekannten SSH-Dienst. Geändert wurde nichts. Beende das andere Programm, oder richte den Rechner ohne SSH ein (--no-ssh). Der Code gilt noch.' \
      'Port 22 is in use already, but not by an SSH service this script knows. Nothing was changed. Stop the other program, or set the computer up without SSH (--no-ssh). The code is still good.'
  fi
  undo_ssh=yes made_dropin=''
  # a socket that was left over would let the new server answer at once
  for unit in $ssh_left; do systemctl stop "$unit" >/dev/null 2>&1 || true; done
  # shellcheck disable=SC2086 # a list
  systemctl mask --runtime $ssh_units >/dev/null 2>&1 || true
  if [ ! -e "$sshd_dropin" ]; then
    [ -d "${sshd_dropin%/*}" ] || (umask 022 && mkdir -p "${sshd_dropin%/*}")
    printf '%s\n' '# GateControl (agent.sh): SSH was not running before. Keys only, no passwords.' \
      'PasswordAuthentication no' 'KbdInteractiveAuthentication no' >"$sshd_dropin"
    chmod 644 "$sshd_dropin" # whatever the umask of this shell is
    made_dropin=yes
  fi
}

release_ssh() {
  # shellcheck disable=SC2086 # a list
  systemctl unmask --runtime $ssh_units >/dev/null 2>&1 || true
}

start_ssh() {
  quiet ssh-keygen -A || true
  # the package is installed: from here on nothing but this script starts the service (a held one shows no settings)
  release_ssh
  case " $ssh_left " in
    *' ssh.socket '*)
      # Debian, Ubuntu 22.04 (one sshd for each connection): the package itself never switches it on, a removed one left it so
      if [ "$(systemctl show -p Accept --value ssh.socket 2>/dev/null)" = yes ]; then systemctl disable --now ssh.socket >/dev/null 2>&1 || true; fi ;;
  esac
  if systemctl is-enabled --quiet ssh.socket 2>/dev/null; then unit=ssh.socket; elif [ "$family" = deb ]; then unit=ssh.service; else unit=sshd.service; fi
  checked=0
  ssh_keys_only "$unit" || checked=$?
  case $checked in
    0) ;;
    1) die "SSH ist auf diesem Rechner aus und bleibt aus: Seine Einstellungen unter /etc/ssh lassen Anmeldungen mit Passwort zu. Gefunden: $why. Ändere das (PasswordAuthentication no) oder schalte SSH bewusst selbst ein. Danach die Zeile noch einmal einfügen, der Code gilt noch." \
      "SSH is off on this computer and stays off: its settings below /etc/ssh allow signing in with a password. Found: $why. Change that (PasswordAuthentication no) or switch SSH on yourself on purpose. Then paste the line again, the code is still good." ;;
    *) ssh_unclear ;;
  esac
  quiet systemctl enable --now "$unit" || die 'Der SSH-Dienst startet nicht (systemctl status ssh).' 'The SSH service does not start (systemctl status sshd).'
  warn "SSH lief bisher nicht und ist jetzt an, nur mit Schlüssel. Passwörter bleiben aus ($sshd_dropin)." \
    "SSH was not running and is on now, with keys only. Passwords stay off ($sshd_dropin)."
}

# shellcheck disable=SC2317,SC2329 # called by the trap
cleanup() {
  if [ -n "$undo_ssh" ]; then
    release_ssh
    for unit in $ssh_units; do
      case " $ssh_before " in *" $unit "*) systemctl stop "$unit" ;; *) systemctl disable --now "$unit" ;; esac >/dev/null 2>&1 || true
    done
    [ -z "$made_dropin" ] || rm -f "$sshd_dropin"
  fi
  rm -rf "$tmp"
}

install_missing() {
  fresh_ssh=''
  if [ -n "$ssh" ]; then
    if ! ssh_runs; then
      fresh_ssh=yes; hold_ssh
    elif ! have sshd && ! ssh_installed; then
      warn 'SSH läuft hier noch, ist aber nicht mehr installiert. Nach dem nächsten Neustart ist es aus. Soll es bleiben, installiere openssh-server.' \
        'SSH still runs here, but it is not installed any more. After the next restart it is off. To keep it, install openssh-server.'
    fi
  fi
  set --
  have nft || set -- "$@" nftables
  if [ -n "$ssh" ]; then
    # (next to a running server of somebody's own no second one)
    if [ -n "$fresh_ssh" ] && ! have sshd; then if [ "$family" = arch ]; then set -- "$@" openssh; else set -- "$@" openssh-server; fi; fi
    [ -z "$tmux" ] || have tmux || set -- "$@" tmux
  fi
  if [ $# -gt 0 ]; then
    step "Installiere, was fehlt: $*" "Installing what is missing: $*"
    [ "$family" != deb ] || quiet apt-get update || warn 'Die Paketlisten sind nicht ganz aktuell, es geht trotzdem weiter.' 'The package lists are not fully up to date, continuing anyway.'
    install_packages "$@"
  fi
  if [ -n "$package" ]; then
    step "Installiere gatecontrol-agent $version" "Installing gatecontrol-agent $version"
    install_packages "$package"
  fi
  if [ -n "$fresh_ssh" ]; then
    start_ssh
  elif [ -n "$ssh" ] && sshd_settings | grep -q '^port ' && ! sshd_settings | grep -qx 'port 22'; then
    warn 'SSH lauscht hier nicht auf Port 22. GateControl verbindet sich aber mit Port 22.' 'SSH does not listen on port 22 here, but GateControl connects to port 22.'
  fi
}

enroll() {
  step 'Melde den Rechner bei GateControl an' 'Signing the computer in at GateControl'
  set -- enroll "$server"
  [ -z "$name" ] || set -- "$@" --name "$name"
  rc=0 renewed=''
  # newer agents read the code from standard input, so it is not in the process list
  case $(gatecontrol-agent help) in
    *--code-stdin*) printf '%s\n' "$code" | gatecontrol-agent "$@" --code-stdin >"$tmp/out" || rc=$? ;;
    *) gatecontrol-agent "$@" "$code" >"$tmp/out" || rc=$? ;;
  esac
  if [ "$rc" -eq 0 ]; then
    renewed=$known
    [ -z "$known" ] || warn 'Der Rechner war schon angemeldet. Den alten Eintrag kannst du in GateControl löschen.' 'The computer was signed in before. You can delete the old entry in GateControl.'
  elif [ -n "$known" ]; then
    die 'Der neue Code wurde nicht angenommen. Der Rechner bleibt angemeldet wie bisher, Anmeldung und Freigaben sind unverändert.' 'The new code was not accepted. The computer stays signed in as before, the sign-in and the shares are unchanged.'
  else
    die 'Die Anmeldung hat nicht geklappt. Erzeuge in GateControl einen neuen Code und füge die neue Zeile ein.' 'Signing in did not work. Create a new code in GateControl and paste the new line.'
  fi
  undo_ssh='' code=''
}

# share <arguments of gatecontrol-agent share>: the service needs a moment after its start
share() {
  tries=0
  until gatecontrol-agent share "$@" >"$tmp/out" 2>&1; do
    tries=$((tries + 1))
    if [ "$tries" -ge 8 ]; then cat "$tmp/out" >&2; return 1; fi
    sleep 2
  done
}

share_all() {
  if [ -n "$ssh" ]; then
    if [ -z "$user" ]; then
      user=gcwartung
      if ! id -u "$user" >/dev/null 2>&1; then
        step "Lege das Konto $user an (ohne Passwort, ohne Administratorrechte)" "Creating the account $user (no password, no administrator rights)"
        gatecontrol-agent ssh account create "$user" >/dev/null || die "Das Konto $user ließ sich nicht anlegen." "The account $user could not be created."
      fi
    fi
    step "Gebe SSH für $user frei" "Sharing SSH for $user"
    if [ -n "$tmux" ]; then share ssh --as "$user"; else share ssh --as "$user" --tmux=false; fi ||
      { ! grep -q '401' "$tmp/out" || die 'GateControl hat den Zugang dieses Rechners inzwischen gesperrt. Lege ihn dort neu an und füge die neue Zeile ein.' 'GateControl has locked the access of this computer in the meantime. Add it there again and paste the new line.'
      die "Der Rechner ist angemeldet, aber SSH ist noch nicht freigegeben. Versuche es später als root mit: gatecontrol-agent share ssh --as $user" "The computer is signed in, but SSH is not shared yet. Try again later as root with: gatecontrol-agent share ssh --as $user"; }
  fi
  if [ -n "$desktop" ]; then
    step 'Gebe den Desktop frei' 'Sharing the desktop'
    share desktop || warn 'Der Desktop ist nicht freigegeben. Alles andere ist eingerichtet.' 'The desktop is not shared. Everything else is set up.'
  fi
  if [ -n "$open" ]; then
    share open || warn '„Ohne Code“ hat GateControl nicht bestätigt, Verbindungen brauchen einen Code von diesem Rechner. Das wird nicht nachgeholt. Versuche es später als root mit: gatecontrol-agent share open' '"Without a code" was not confirmed by GateControl, connections need a code from this computer. This is not made up for. Try again later as root with: gatecontrol-agent share open'
  elif [ -n "$renewed" ]; then
    # signed in anew without --open: an older "without a code" does not live on
    share code || die 'Der Rechner ist angemeldet, verlangt aber vielleicht keinen Code. Rufe als root auf: gatecontrol-agent share code' 'The computer is signed in, but may not ask for a code. Run as root: gatecontrol-agent share code'
  fi
  if [ -r /etc/ufw/ufw.conf ] && grep -q '^ENABLED=yes' /etc/ufw/ufw.conf; then
    warn 'Die Firewall ufw ist an. Falls keine Verbindung zustande kommt: ufw allow in on wg-gc' 'The firewall ufw is on. If no connection comes about: ufw allow in on wg-gc'
  fi
}

# Connected to this GateControl already, and no code: only the agent is brought up to date.
update_connected() {
  if [ -n "$user$name$desktop" ] || [ -z "$tmux" ]; then
    warn 'Der Rechner ist schon verbunden. Konto, Name und Desktop bleiben, wie sie sind.' 'This computer is connected already. Account, name and desktop stay as they are.'
  fi
  if [ -n "$package" ]; then
    step "Aktualisiere gatecontrol-agent von $installed auf $version" "Updating gatecontrol-agent from $installed to $version"
    install_packages "$package"
    # (a service that somebody switched off stays off)
    tries=0
    while systemctl is-enabled --quiet gatecontrol-agent.service 2>/dev/null && ! gatecontrol-agent status >/dev/null 2>&1; do
      tries=$((tries + 1))
      [ "$tries" -lt 20 ] || die 'Der Agent ist installiert, sein Dienst antwortet aber nicht. Den Grund zeigt: journalctl -u gatecontrol-agent' \
        'The agent is installed, but its service does not answer. For the reason see: journalctl -u gatecontrol-agent'
      sleep 2
    done
    step "Fertig: gatecontrol-agent wurde von $installed auf $version aktualisiert. Anmeldung und Freigaben sind wie vorher." \
      "Done: gatecontrol-agent was updated from $installed to $version. The sign-in and the shares are as before."
    return
  fi
  # as new as this script or newer: the agent looks for itself
  case $(gatecontrol-agent help) in
    *' update '*) LC_ALL=$lang gatecontrol-agent update ;;
    *) step "gatecontrol-agent $installed ist aktuell, der Rechner ist verbunden. Es gibt nichts zu tun." "gatecontrol-agent $installed is up to date and this computer is connected. There is nothing to do." ;;
  esac
}

# Everything else is done by the agent: it shows the code, waits for the confirmation, and only then installs what is missing,
# brings SSH up with keys only, signs in and shares (gatecontrol-linux-agent, docs/HANDBUCH.md).
confirm_in_gatecontrol() {
  if [ -n "$package" ]; then
    step "Installiere gatecontrol-agent $version" "Installing gatecontrol-agent $version"
    [ "$family" != deb ] || quiet apt-get update || warn 'Die Paketlisten sind nicht ganz aktuell, es geht trotzdem weiter.' 'The package lists are not fully up to date, continuing anyway.'
    install_packages "$package"
  fi
  case $(gatecontrol-agent help) in
    *'setup <server>'*) ;;
    *) installed=$(gatecontrol-agent version | sed 's/.* //')
      die "Der installierte gatecontrol-agent $installed kann das noch nicht, nötig ist $version. Aktualisiere ihn, oder erzeuge in GateControl unter Fernzugriff einen Code und nimm die Zeile von dort." \
        "The installed gatecontrol-agent $installed cannot do this yet, $version is needed. Update it, or create a code in GateControl under Remote access and use the line from there." ;;
  esac
  set -- setup "$server" --lang "$lang"
  [ -z "$user" ] || set -- "$@" --user "$user"
  [ -z "$name" ] || set -- "$@" --name "$name"
  [ -n "$tmux" ] || set -- "$@" --no-tmux
  [ -z "$desktop" ] || set -- "$@" --desktop
  gatecontrol-agent "$@"
}

main() {
  undo_ssh=''
  tmp=$(mktemp -d)
  trap cleanup EXIT
  trap 'exit 130' HUP INT TERM
  read_arguments "$@"
  if [ "$(id -u)" -ne 0 ]; then through_sudo; return; fi
  step 'Prüfe das System' 'Checking the system'
  check_system
  download_agent
  # (setup.json: a set-up that was cut off goes on)
  if [ -n "$console" ] && [ -n "$known" ] && [ ! -e "${agent_json%/*}/setup.json" ]; then update_connected; return; fi
  if [ -n "$console" ]; then confirm_in_gatecontrol; return; fi
  # SSH before signing in: the first report to GateControl has to carry the host key
  install_missing
  enroll
  share_all
  step 'Fertig. Der Rechner steht jetzt in GateControl unter „Fernzugriff“.' 'Done. The computer is now in GateControl under "Remote access".'
}

main "$@"
exit
}
