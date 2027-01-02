# Services that only GateControl reaches

guacd (remote desktop, port 4822) and the virus scanner "ClamAV auf diesem
Server" (port 3310) listen on 127.0.0.1 of the server. GateControl lets only
itself connect to them (`src/services/localServices.js`).

- **How:** a chain of its own, `GC_LOCAL`, in the firewall of the server, for
  connections from the server itself (`-o lo`) to these ports. Root may talk to
  them. For every other account the connection ends with the first data. No other
  rule and no policy is touched. IPv6 gets the same rules when the server has it.
- **Who connects as root:** the server process (`supervisord.conf` has
  `user=root` and no other account for `node`). Both the remote desktop
  (`src/tunnel/guacTunnel.js`) and the scanner (`src/services/scan/clamd.js`)
  connect from this process, no helper does. Caddy never connects to them.
- **Health checks:** the one of the ClamAV image runs as root. The one of the
  guacd image (`nc -z`) runs as the account `guacd` and only connects, which
  stays possible. That is why the connection is ended with the first data and not
  refused.
- **The scanner** is only included when it is the one of GateControl. One of your
  own ("ClamAV im Netz") stays as it is.
- **When it cannot be set** (no iptables, no `xt_owner`, a user namespace):
  everything stays as it was, with a line in the log and a hint on the security
  page (`local_services`).
- **Cleaning up:** the rules go when the server stops. `entrypoint.sh` takes away
  what a killed one left (`scripts/local-services-clear.sh`). An older version
  that starts with a rule left over works as before, it connects as root as well.
  Every five minutes the server looks whether the rules still stand in front.
- **Off:** `GC_LOCAL_SERVICES_GUARD=0` in `.env`, then `docker compose up -d`.
- **Test:** `tests/live/local-services.sh`, in a network of its own.

Whoever sends much and closes at once loses what was not sent yet, root as well:
a closed connection has no owner any more. GateControl waits for the answer
before it closes.

An account that may become root or use Docker is not kept out by this.
