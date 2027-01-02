# When the web server does not start

GateControl's web server (Caddy) needs the ports of its configuration, usually 80
and 443. When it does not start, GateControl goes on trying for ever.

- **Trying again** (`scripts/caddy-start.sh`): a start that did not last ten
  seconds makes the next one wait 1, 2, 4 … seconds. While a port is taken at
  most 30 seconds, else at most five minutes, so that a broken configuration does
  not fill the log.
- **Which port** (`src/utils/listenPorts.js`, `src/bin/caddy-taken.js`): read from
  the kernel's lists while Caddy does not run, IPv4 and IPv6, all ports of the
  exported configuration, passed-on ones included. No port is opened for a try.
  The program that has it cannot be seen from inside the container.
- **The log** names the port and the command that shows the program on the server:
  `sudo ss -ltnp 'sport = :443'`.
- **Notice** (`src/services/webServer.js`): after a minute without web server the
  administrators get `webserver_down`, and `webserver_up` when it runs again, each
  once. The apps reach GateControl through the web server, so what arrives
  meanwhile is the e-mail, for whoever gets mails about the resources of the
  server.
- **`/health` stays red** while the web server is missing. `update.sh` goes on
  going back from a version whose web server does not start.
