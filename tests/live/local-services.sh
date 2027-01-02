#!/bin/bash
# The rules of src/services/localServices.js in a network of its own, never in that of the machine: it ends at once when it is not in one.
#   sudo unshare -n bash tests/live/local-services.sh        GC_TEST_IPV6=required: without IPv6 it fails (CI)
# Root reaches both ports; another account connects (the health check of guacd does no more) but gets no data through; other ports and other
# rules stay as they are; everything is gone after the clean-up.
set -euo pipefail
[ "$(id -u)" = 0 ] && [ "$(readlink /proc/self/ns/net)" != "$(readlink /proc/1/ns/net)" ] || { echo "not in a network of its own"; exit 1; }
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
ip link set lo up
sysctl -qw net.ipv4.tcp_fastopen=1543 net.ipv4.tcp_fastopen_blackhole_timeout_sec=0 # data in the first packet, for every service (looked at when it starts to listen)
iptables -A OUTPUT -o lo -j ACCEPT; iptables -A OUTPUT -p tcp --dport 9 -j DROP
before="$(iptables -S; ip6tables -S 2>/dev/null || true)"

node -e '
const net = require("net");
for (const p of [3310, 4822, 4823]) for (const h of ["127.0.0.1", "::1"]) { const s = net.createServer((c) => { c.on("error", () => {}); c.pipe(c); }); s.on("error", () => {}); s.listen(p, h); }
setTimeout(() => process.exit(), 60000);' &
ECHO=$!
trap 'kill $ECHO 2>/dev/null || true' EXIT
sleep 1
# $1 = account, $2 = address, $3 = port, $4 = bytes to send (0: only connect) → "back" | "connected" | "refused"
talk() {
  setpriv --reuid "$1" --regid "$1" --clear-groups "$(command -v node)" -e '
const [host, port, n] = process.argv.slice(1); let got = 0; let up = false;
const c = require("net").connect({ host, port: Number(port) }); c.setNoDelay(true);
const end = (w) => { console.log(w); process.exit(); };
c.on("connect", () => { up = true; if (n === "0") return end("connected"); c.write(Buffer.alloc(Number(n), 97)); });
c.on("data", (d) => { got += d.length; if (got >= Number(n)) end("back"); }); c.on("error", () => end("refused")); c.on("close", () => end("refused"));
setTimeout(() => end(up ? "silent" : "refused"), 3000);' "$2" "$3" "$4"
}
is() { local got; got="$(talk "$1" "$2" "$3" "$4")"; [ "$got" = "$5" ] || { echo "account $1, $2 port $3, $4 bytes: $got, expected $5"; exit 1; }; }

is 65534 127.0.0.1 4822 5 back
hosts=127.0.0.1; if [ "$(talk 0 ::1 4822 5)" = back ]; then hosts="127.0.0.1 ::1"; elif [ "${GC_TEST_IPV6:-}" = required ]; then echo "no IPv6 here, but it has to be tested"; exit 1; else echo "(no IPv6 here)"; fi
guard() { NODE_ENV=test node --require "$ROOT/tests/helpers/test-env.js" -e '
const S = require(process.argv[1] + "/src/services/localServices"); require(process.argv[1] + "/src/services/scan").getConfig = () => ({ engine: process.argv[2] });
S.apply().then((s) => { console.log(JSON.stringify(s)); process.exit(s.on ? 0 : 1); });' "$ROOT" "$1"; }

# data in the very first packet (Fast Open), as account 65534 to $1:$2 → "back" | "refused"
early() { setpriv --reuid 65534 --regid 65534 --clear-groups python3 -c '
import signal, socket, sys
signal.alarm(5)
s = socket.socket(socket.AF_INET6 if ":" in sys.argv[1] else socket.AF_INET)
try:
    s.sendto(b"early", 0x20000000, (sys.argv[1], int(sys.argv[2]))); print("back" if s.recv(9) else "refused")
except OSError: print("refused")' "$1" "$2"; }
[ "$(early 127.0.0.1 4822)" = back ] || { echo "Fast Open does not work here at all"; exit 1; }

for stamps in 0 1; do
sysctl -qw net.ipv4.tcp_timestamps=$stamps
guard clamav_local
for host in $hosts; do
  for port in 3310 4822; do
    for _ in 1 2; do [ "$(early "$host" "$port")" = refused ] || { echo "$host port $port: data in the first packet"; exit 1; }; done
    is 0 "$host" "$port" 5 back; is 0 "$host" "$port" 300000 back
    is 65534 "$host" "$port" 0 connected
    for n in 1 5 300 300000; do is 65534 "$host" "$port" "$n" refused; done
    is 1000 "$host" "$port" 1 refused
  done
  is 65534 "$host" 4823 300 back
done
done
guard clamav_local >/dev/null; [ "$(iptables -S OUTPUT | grep -c 'GC_LOCAL')" = 2 ] || { echo "set twice"; exit 1; }
# another program puts a rule in front, and the scanner of GateControl is not chosen any more
iptables -I OUTPUT 1 -o lo -j ACCEPT; is 65534 127.0.0.1 4822 5 back
guard none >/dev/null; is 65534 127.0.0.1 4822 5 refused; is 65534 127.0.0.1 3310 5 back
iptables -D OUTPUT -o lo -j ACCEPT
# killed: what is left goes before the next start
sh "$ROOT/scripts/local-services-clear.sh"; sh "$ROOT/scripts/local-services-clear.sh"
is 65534 127.0.0.1 4822 5 back
[ "$(iptables -S; ip6tables -S 2>/dev/null || true)" = "$before" ] || { echo "not as before:"; iptables -S; exit 1; }
echo "local services: ok"
