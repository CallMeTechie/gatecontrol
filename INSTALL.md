# Installation Guide

> **New here?** The [user guide](docs/guide/README.md) explains setting up the server and gateways step by step, also for non-professionals – with an FAQ. This document is the detailed technical reference behind it.

This is the complete step-by-step install guide for GateControl. It assumes a fresh Linux host with root access and no previous GateControl setup. Existing installations that want to move to the recommended directory layout should read **[§12 Migration from older setups](#12-migration-from-older-setups)** at the end.

For a one-line summary see the Quick Start in the [README](README.md). This document covers the full flow from DNS to first login.

---

## Table of Contents

1. [Prerequisites](#1-prerequisites)
2. [Directory layout](#2-directory-layout)
3. [Download the setup files](#3-download-the-setup-files)
4. [Configure `.env`](#4-configure-env)
5. [First start](#5-first-start)
6. [First login](#6-first-login)
7. [First peer and first route](#7-first-peer-and-first-route)
8. [Verifying the installation](#8-verifying-the-installation)
9. [Troubleshooting](#9-troubleshooting)
10. [Backup and restore](#10-backup-and-restore)
11. [Updates](#11-updates)
12. [Migration from older setups](#12-migration-from-older-setups)

---

## 1. Prerequisites

### Hardware

| Resource | Minimum | Recommended |
|---|---|---|
| CPU | 1 vCPU | 2 vCPU |
| RAM | 1 GB | 2 GB |
| Disk | 20 GB | 40 GB (more for long activity logs and Caddy access logs) |

### Software

- **OS:** Any modern Linux distribution (Debian 11+, Ubuntu 22.04+, Fedora, Rocky, Alma, Alpine). Tested on Debian 13.
- **Docker Engine:** 24.0 or newer
- **Docker Compose:** v2 (part of Docker Engine since 23.0)
- **WireGuard kernel module:** present on most modern kernels. The container does not need an external install, but WireGuard capabilities (`NET_ADMIN`) must be grantable to the container.

### DNS

Before starting the container you need **one DNS A-record** (plus optionally AAAA for IPv6) pointing to the public IP of the host:

```
gate.example.com.   IN  A   198.51.100.42
```

GateControl uses this name for two purposes:

- **Admin UI** via `GC_BASE_URL` — Caddy provisions a Let's Encrypt certificate for it automatically on first start.
- **WireGuard endpoint** if you also set `GC_WG_HOST=gate.example.com`. (`GC_WG_HOST` may be a bare public IP instead, but using the same hostname simplifies peer configs.)

Per-route domains (for reverse-proxy routes you create later) need separate A-records pointing to the same host.

### Ports

| Port | Protocol | Purpose | Must be reachable from |
|---|---|---|---|
| 80 | TCP | HTTP → HTTPS redirect, **ACME HTTP-01 challenge** | Internet |
| 443 | TCP | HTTPS admin UI and all reverse-proxy routes | Internet |
| 443 | UDP | HTTP/3 (optional but recommended) | Internet |
| 51820 | UDP | WireGuard VPN endpoint | Internet |
| 53 | TCP/UDP on `127.0.0.1` and on the VPN subnet gateway IP (`10.8.0.1` by default) | Internal DNS for VPN peers | Container only (loopback and WG interface) |

If anything already binds `127.0.0.1:53` on the host (a common cause: NetworkManager-dnsmasq, libvirt-dnsmasq, bind9), the GateControl container will refuse to start. `systemd-resolved` binds `127.0.0.53` and does **not** conflict. The entrypoint checks this explicitly and exits with a clear message if it finds another listener.

Open the first four ports in your cloud firewall / iptables / ufw before you start the container.

---

## 2. Directory layout

Create a dedicated deploy directory — **separate from any cloned source repository**. The recommended path is `/opt/gatecontrol/`:

```
/opt/gatecontrol/
├── docker-compose.yml    # image, ports, volume
├── .env                  # your config (passwords, domain, etc.)
├── update.sh             # helper to pull latest and restart
└── data/                 # created on first start — holds DB, certs, keys, WG config
```

> **Note:** The shipped `docker-compose.yml` binds `./data:/data`. Installations set up with an older compose file keep `/data` in the **named Docker volume** `gatecontrol-data` – do not simply switch such an installation to the new file (it would start with an empty database); move it as described in [§12](#12-migration-from-older-setups). Until then `update.sh` detects the volume by itself.

Why separate from the source repository:

- Cleaner mental model: "code" and "config" never get mixed.
- Safe to clone/wipe/update the source repo without losing production state.
- One-line backup: `tar czf backup.tar.gz /opt/gatecontrol` captures everything.

```bash
mkdir -p /opt/gatecontrol
cd /opt/gatecontrol
```

---

## 3. Download the setup files

There are three options. They all end with the same files in `/opt/gatecontrol/`.

### Option A — Interactive setup (recommended)

Download and run `setup.sh`. It installs Docker if missing, walks you through `.env` values interactively, generates secure secrets, and starts the container:

```bash
cd /opt/gatecontrol
curl -fsSLO https://github.com/CallMeTechie/gatecontrol/releases/latest/download/setup.sh
curl -fsSLO https://github.com/CallMeTechie/gatecontrol/releases/latest/download/docker-compose.yml
curl -fsSLO https://github.com/CallMeTechie/gatecontrol/releases/latest/download/.env.example
bash setup.sh
```

`setup.sh` also asks for the time zone (`TZ` in `.env`), creates the `data/` folder, copies `update.sh` out of the image and, on request, sets up the 5-minute update schedule (see [§11](#11-updates)).

Skip straight to [§6 First login](#6-first-login) — setup.sh does the rest.

### Option B — Manual (full control)

```bash
cd /opt/gatecontrol
curl -fsSLO https://github.com/CallMeTechie/gatecontrol/releases/latest/download/docker-compose.yml
curl -fsSLO https://github.com/CallMeTechie/gatecontrol/releases/latest/download/.env.example
curl -fsSLO https://dl.activ8.dev/callmetechie/gatecontrol/latest/update.sh
chmod +x update.sh
cp .env.example .env
```

Proceed to [§4 Configure `.env`](#4-configure-env).

### Option C — Air-gapped / offline

For hosts without internet access during install, download the image tarball from a release:

```bash
curl -fsSLO https://github.com/CallMeTechie/gatecontrol/releases/latest/download/gatecontrol-image.tar.gz
docker load < gatecontrol-image.tar.gz
rm gatecontrol-image.tar.gz
```

Continue with the `docker-compose.yml` and `.env.example` from Option B.

### Image source (licence registry)

Release images come from the ACTIV.8 licence registry, `registry.activ8.dev/callmetechie/gatecontrol` (tags `latest` and the version, e.g. `1.335.0`). It serves the same images as `ghcr.io/callmetechie/gatecontrol` but only after a login with a GateControl licence key as password (the user name is ignored; we use `lizenz`):

```bash
read -r -s -p "Licence key: " K && printf '%s\n' "$K" | docker login registry.activ8.dev -u lizenz --password-stdin; unset K
```

- `setup.sh` asks for the key (optional, not shown, not stored) and logs in. Without a key — or when the login fails — it loads the image from `ghcr.io` as before and writes that source into `docker-compose.yml`.
- `update.sh` logs in before every pull from the registry, with the key of this installation: the key the running container uses (`GC_LICENSE_KEY`, else the key activated under Settings → License), else `GC_LICENSE_KEY` in `.env`. The key goes to Docker on stdin only — never on a command line or into the log. Docker keeps the login in `/root/.docker/config.json` (as with any `docker login`).
- An install whose `docker-compose.yml` still names `ghcr.io/callmetechie/gatecontrol` is moved over by `update.sh` once it finds a licence key and the login and a pull succeed: only then is the image line rewritten (previous file: `docker-compose.yml.ghcr.bak`). Without a licence key nothing changes. A failed attempt is logged and retried after an hour; the update itself then runs from `ghcr.io` as before.
- A `docker-compose.yml` that names the registry and whose login or pull fails ends the run as **failed** (dashboard: "Update failed"); the running version stays untouched.
- Option B without a licence key: replace the image line with `ghcr.io/callmetechie/gatecontrol:latest`. Option C: tag the loaded image to match, e.g. `docker tag gatecontrol:latest ghcr.io/callmetechie/gatecontrol:latest`, and use the same line.

---

## 4. Configure `.env`

Edit `/opt/gatecontrol/.env`. Three values are **required**; everything else has sensible defaults.

### Required

| Variable | What it is | Example |
|---|---|---|
| `GC_ADMIN_PASSWORD` | Initial password for the `admin` account. Read **only** on first start — later changes happen in the UI. | `R7!xK2#wPq9$Lm4v` |
| `GC_WG_HOST` | Public IP or hostname your VPN clients dial. Must be reachable from the internet on UDP/51820. | `gate.example.com` or `198.51.100.42` |
| `GC_BASE_URL` | Full URL of the admin UI. Caddy uses the hostname to request a Let's Encrypt certificate. | `https://gate.example.com` |

### Strongly recommended

| Variable | Why | Example |
|---|---|---|
| `GC_CADDY_EMAIL` | Lets Encrypt contacts you for expiry warnings and certificate issues. Without it, certs still work but you get no recovery channel. | `admin@example.com` |
| `TZ` | The server's time zone. The gateways take it over (port scan, speed test plan, DNS filter times); without `TZ` server and gateways use UTC. Not in `.env.example` – add it yourself. After changes run `docker compose up -d`, not `docker restart`. | `Europe/Berlin` |

### Optional — left empty for auto-generation

| Variable | Default behavior if unset |
|---|---|
| `GC_SECRET` | A 48-byte session secret is generated on first start and persisted to `/data/.session_secret` (chmod 600). |
| `GC_ENCRYPTION_KEY` | A 32-byte AES-256 key is generated and persisted to `/data/.encryption_key` (chmod 600). **Back this up.** Restoring a DB without the matching key fails. |

See `.env.example` in the repository for the full reference including WireGuard tuning, rate limits, timeouts, client update repos, and licensing keys.

The licence server addresses (`GC_LICENSE_SERVER`, `GC_LICENSE_SERVER_V2`, `GC_LICENSE_JWKS_URL`, `GC_LICENSE_EOL_URL`) are optional and accept a **comma separated list with fallback**: the next address is only tried after a network error, a timeout or a 5xx, never after an answer such as 403, 422 or 429. Left empty, only the licence server ACTIV.8 applies (for `GC_LICENSE_EOL_URL` also the release asset on GitHub, see `.env.example`). A list that still contains the former default address of the website gets it replaced by the ACTIV.8 address at start (or dropped when the list already names that address); your own addresses and their order stay, and the log names the affected variables. The token issuer stays `callmetechie.de` – it is not an address.

### Edit the file

```bash
cd /opt/gatecontrol
nano .env   # or vim, or any editor
```

Set the three required values. Save and exit.

---

## 5. First start

```bash
cd /opt/gatecontrol
docker compose up -d
docker compose logs -f
```

On the first run the entrypoint does several things. Expect to see, in roughly this order:

1. `» Auto-detected egress interface: <name>` — the outbound network interface used for VPN NAT. If you see `eth0` falling back, it is correct on most cloud VMs; hosts with non-standard NIC names are detected automatically.
2. `» MASQUERADE rule active: 10.8.0.0/24 → <iface>` — iptables NAT rule installed.
3. `» Generating WireGuard server keypair...` — one-time on first start only. The private key is persisted to `./data/wireguard/wg0.conf` with `chmod 600`.
4. `» Session secret generated and saved` — one-time on first start.
5. `» Encryption key generated and saved` — one-time on first start.
6. `» Generating dnsmasq config (split-horizon for <hostname> → 10.8.0.1)...` — internal DNS config.
7. `» Exporting Caddy JSON from DB...` — on a fresh install the DB has no user-defined routes, but the **management-UI route** (`GC_BASE_URL` hostname → `127.0.0.1:3000`) is injected automatically. You do not need to configure this route by hand.
8. `» Starting services via supervisord...`
9. Caddy boots, acquires Let's Encrypt certificate for the `GC_BASE_URL` hostname. First cert fetch takes 10–30 seconds. Watch for:
   - `obtaining certificate` followed by
   - `certificate obtained successfully`
   - If you see `lookup <hostname>: no such host` or `unable to fetch certificate`, DNS is not yet propagated — wait and the ACME client will retry.
10. WireGuard starts, interface `wg0` comes up.
11. Node.js web application starts on `127.0.0.1:3000`. Caddy proxies requests on the `GC_BASE_URL` hostname to it.

Exit the log tail with `Ctrl+C` — the container keeps running in the background.

---

## 6. First login

Open `GC_BASE_URL` in your browser, for example `https://gate.example.com`.

- **Username:** `admin` (configurable via `GC_ADMIN_USER`)
- **Password:** the value you set in `GC_ADMIN_PASSWORD`

### The management-UI route is automatic

You do **not** need to create a reverse-proxy route for the admin UI itself. GateControl inspects `GC_BASE_URL` and injects a Caddy route that maps the hostname to the internal Node.js port. This is how the chicken-and-egg problem of "I need the UI to configure the UI" is resolved on first start.

### Recommended first actions

1. **Change the admin password** — user menu at the top right → Profile → Change Password. From this point `GC_ADMIN_PASSWORD` in `.env` is irrelevant; the hash lives in the DB.
2. **Configure SMTP** (optional but useful) — Settings → Sending e-mail. Required for route authentication that uses email OTP, for email alerts, and for the test email feature.
3. **Configure email alerts** (optional) — Settings → Notifications. Pick which event groups should trigger notifications.
4. **Review security settings** — Settings → Sign-in & accounts (Account lockout). The defaults (password complexity, account lockout after failed logins) are reasonable; adjust to your policy.

---

## 7. First peer and first route

### Create a VPN peer

1. **Peers** → **New peer**
2. Give it a name (e.g. `laptop-alice`).
3. GateControl auto-generates a keypair and allocates an IP from `GC_WG_SUBNET` (default `10.8.0.0/24`, first peer gets `10.8.0.2`).
4. Click **Download config** for a `.conf` file or scan the displayed QR code with the WireGuard mobile app.
5. The peer shows as online once the client completes the first handshake (check the status dot on the peer list).

### Create a reverse-proxy route

Typical use: expose an internal service behind the VPN via HTTPS on a public domain.

1. Create the DNS A-record for `service.example.com` pointing to the GateControl host's public IP.
2. **Routes** → **New route**
3. **Domain:** `service.example.com`
4. **Target:** pick the peer from the dropdown (e.g. `laptop-alice`); the IP is filled in automatically. Or set a manual IP.
5. **Target port:** the port the service listens on inside the peer's network (e.g. `80`, `8080`, `5001`).
6. **Backend HTTPS** if the target uses self-signed TLS (e.g. Synology DSM on port 5001).
7. Save.

Within a few seconds Caddy acquires the certificate and starts serving the route.

---

## 8. Verifying the installation

### Container health

```bash
cd /opt/gatecontrol
docker compose ps
```

Expected:

```
NAME          IMAGE                                       STATUS                   PORTS
gatecontrol   registry.activ8.dev/callmetechie/gatecontrol:latest     Up 2 minutes (healthy)
```

The `(healthy)` badge means Docker's internal healthcheck on `/health` passed.

### `/health` endpoint

From inside the host:

```bash
curl -s http://127.0.0.1:3000/health | jq
```

Expected:

```json
{
  "ok": true,
  "version": "1.52.0",
  "uptime": 42,
  "db": true,
  "wireguard": true,
  "caddy": true
}
```

From the internet (anonymous request):

```bash
curl -s https://gate.example.com/health
```

Expected — no internal detail is leaked to anonymous callers:

```json
{"ok":true}
```

Logged-in admins see the full detail from the browser too: open `GC_BASE_URL/health` in the same tab where you are logged in.

### Container logs

```bash
docker compose logs --tail 100
```

The shipped `docker-compose.yml` rotates the container logs of `gatecontrol` and `guacd` (`json-file`, 3 × 10 MB). Docker's default never rotates; on hosts installed before 1.126, add the same `logging:` block to both services in your `docker-compose.yml` and run `docker compose up -d` once.

No `level=error` lines should appear after the initial bootstrap. Common non-errors you **can** ignore:

- `dnsmasq warning: interface wg0 does not currently exist` during startup — dnsmasq comes up before wg-quick; `bind-dynamic` takes care of it.
- `storage cleaning happened too recently; skipping for now` — Caddy self-log on every start.

---

## 9. Troubleshooting

### Container refuses to start: `GC_ADMIN_PASSWORD is not set or still default`

Set `GC_ADMIN_PASSWORD` in `.env` to a real password and re-run `docker compose up -d`. The entrypoint refuses to boot with the placeholder value `changeme` on purpose.

### Container refuses to start: `GC_WG_HOST is not set or still the example value`

Same — set `GC_WG_HOST` in `.env`. Any value other than `gate.example.com` passes.

### Container exits with `127.0.0.1:53 is already bound`

Another process on the host owns the DNS port the container needs for its internal dnsmasq. Identify and stop the conflict:

```bash
ss -lntup | grep ':53 '
```

Common culprits:

- **NetworkManager-dnsmasq** — `systemctl disable --now NetworkManager` (on headless servers).
- **libvirt dnsmasq** — `systemctl disable --now libvirtd` or reconfigure libvirt's default network.
- **bind9 / named** — either stop it or move GateControl to a different host.

`systemd-resolved` (binds `127.0.0.53`) does **not** conflict.

### Let's Encrypt fails: `unable to fetch certificate`

The most common causes, in order:

1. **DNS not propagated yet.** Let's Encrypt must resolve your hostname to this host from the public internet. `dig +short gate.example.com` must return your public IP. Give DNS up to 30 minutes after setting the record.
2. **Port 80 not reachable from the internet.** ACME HTTP-01 challenges arrive on port 80. Open it in your cloud firewall.
3. **Hitting Let's Encrypt rate limits.** If you restarted many times in a short window, you may be rate-limited for ~1 hour. Check Caddy logs for `rateLimited` responses.

Caddy retries automatically with exponential backoff — you do not need to restart the container.

### Admin UI shows SSL/TLS errors in the browser (`ERR_SSL_PROTOCOL_ERROR`)

Three things to check, in order:

1. **Container still booting?** First cert fetch takes 10–30 seconds. Wait and reload.
2. **DNS pointing to the right host?** `curl -v https://gate.example.com 2>&1 | grep -i "connected"` — the IP in parentheses must be this host's public IP.
3. **Someone ran the test suite against the live admin API?** GateControl uses `network_mode: host` for dynamic L4 port binding. Running `npm test` on the host while the container is active used to overwrite Caddy's live config. This was fixed in v1.50.9 — if you are on an older version, update and the problem goes away for good.

### `/health` returns 503

Read the JSON from a localhost call (`curl -s http://127.0.0.1:3000/health`). Whichever of `db`, `wireguard`, `caddy` is `false` tells you what is broken:

- `db: false` — SQLite file permissions wrong or disk full. `ls -la /opt/gatecontrol/data/gatecontrol.db` should show owner `101:_ssh` (that's the container's `gatecontrol` user on the host).
- `wireguard: false` — `/sys/class/net/wg0` missing. `docker compose logs` for wg-quick errors.
- `caddy: false` — Caddy does not answer on its socket inside the container, or a request through it does not reach the app. `docker compose logs` for Caddy crashes.

### VPN peers connect but have no internet

The `GC_NET_INTERFACE` auto-detection picks the default-route interface. If your host uses a weird name (e.g. containers-inside-containers), it may fail and fall back to `eth0`. Set `GC_NET_INTERFACE` explicitly in `.env` and restart:

```bash
ip route | awk '/^default/ {print $5; exit}'   # find your real interface name
```

---

## 10. Backup and restore

### What to back up

Everything under `/opt/gatecontrol/` — in particular:

- `.env` — your config (passwords, domain).
- `data/gatecontrol.db` — the database (peers, routes, users, sessions, logs).
- `data/.encryption_key` — the AES-256 key for encrypted DB columns. **Without this key the DB is useless.**
- `data/.session_secret` — session cookie signing key. Losing this only invalidates existing sessions; not critical.
- `data/wireguard/wg0.conf` — WireGuard server private key. Regenerated on re-install, but existing peers would need new configs without it.
- `data/caddy/` — certificates and private keys. Can be re-issued by Let's Encrypt, but rate limits apply if you restore often.

### Full backup (recommended)

```bash
BACKUP=/backup/gatecontrol-$(date +%F).tar.gz
tar czf "$BACKUP" -C /opt gatecontrol
chmod 600 "$BACKUP"   # contains secrets — protect accordingly
```

The resulting archive is self-contained and can restore the entire installation. Store it encrypted or on an access-controlled volume.

It also holds the logs (`data/caddy/access.log`, `data/logs/`) with addresses of and requests to your services; older lines hold search words of GateControl too. The backups GateControl makes itself hold no log files.

### In-UI backup

Settings → Backups → **Download configuration**. This produces a portable JSON file with peers, routes, route auth configs, ACL rules, settings, webhooks, and encrypted keys. The backup contains all accounts, so GateControl asks “Is it you?” before every download (passkey or 2FA code, the password without either). Restore under Settings → **Danger zone** — works across GateControl instances as long as the encryption key is the same (or you are restoring onto the same instance).

The in-UI backup does **not** include Caddy certificates — those are re-issued automatically after restore.

### Off-site backups (Pro, "scheduled backups")

After every automatic backup GateControl can upload an encrypted copy to SFTP (key authentication with a key GateControl generates — add its public key to `~/.ssh/authorized_keys` on the target), SMB, S3-compatible storage or WebDAV (Settings → Backups). The files are called `gatecontrol-YYYYMMDD-HHmmss.gcbk`; per target only the newest *n* of these are kept, other files are never touched. They are encrypted with your off-site passphrase (scrypt + AES-256-GCM) and — unless you switch it off — contain the encryption key, so **passphrase + file are enough to restore on new hardware**: upload the `.gcbk` under Settings → Danger zone (restore) and enter the passphrase. Without GateControl: `node src/bin/offsite-decrypt.js <file.gcbk> -o backup.json [-k encryption_key]` (inside the container: `docker exec -it gatecontrol node /app/src/bin/offsite-decrypt.js …`). Keep the passphrase outside the server — it cannot be recovered. A NAS in the LAN behind a gateway is reached like a storage target through the **"Connection"** choice (WebDAV, SMB, SFTP): "Through a VPN device" (the gateway or the NAS as a peer, plus the port) or "Through a route" (an L4 route, may stay internal only; WebDAV over http also an HTTP route through a gateway). For WebDAV the URL still sets the path, the host name and the name for the certificate check — store a private DSM certificate under "Own certificate or CA (PEM)". "Take over a storage target from Drive/plugins" fills in the URL, user, connection and certificate of a storage target and copies its password when you save (once, not linked). If the NAS's name points at this server itself and the connection fails, the test says so. The old way — the server's VPN address (`10.8.0.1` by default) and the listen port of an internal L4 route as host — still works.

---

## 11. Updates

### Automatic update

`update.sh` is a host-side helper (it is **not** part of the container image) that keeps the server on the latest GHCR image. Run it from the deployment directory:

```bash
cd /opt/gatecontrol
./update.sh
```

What it does:

1. Pulls `:latest` of the image named in `docker-compose.yml` — `registry.activ8.dev/callmetechie/gatecontrol` after a `docker login` with the licence key, or `ghcr.io/callmetechie/gatecontrol` on installs without a licence key (see [Image source](#image-source-licence-registry)). A login or pull failure aborts; the running container stays untouched.
2. Compares the **running container's image digest** against the `:latest` digest — *not* the `docker pull` output. (`docker pull` reporting "Image is up to date" is a no-op whenever `:latest` was already pulled locally while the container still runs an older image — which would otherwise skip the update silently.)
3. Equal → logs `Already up to date` and exits 0 (no recreate).
4. Different (or no container running yet) → `docker compose up -d --force-recreate --wait`, which blocks until the container's healthcheck passes. A broken image is therefore reported as a **failed deploy** (exit 1), not a silently unhealthy box.
5. Logs to `/var/log/gatecontrol-update.log` and stdout.

**Run it from the deployment directory** (`/opt/gatecontrol`). The script refuses (exit 3) to recreate the container from any directory other than the one it was actually deployed from: running it from the source checkout would use that copy's `docker-compose.yml`, mount a different `/data` volume, and wipe the live database.

#### Schedule it

Add a host cron job (as root, pointing at the **deployment** directory):

```
# /etc/cron.d/gatecontrol-update
*/5 * * * * root /opt/gatecontrol/update.sh
```

`*/5` (every 5 minutes) is **required** for this feature, in both modes — the dashboard's update status, the freshness check, and the "Update now" trigger all rely on the script running at least every 5 minutes. A daily interval (e.g. `0 3 * * *`) is **not suitable** here: it would leave a manual "Update now" request unprocessed for up to 24 hours and make the dashboard show a permanent false "stale" status. A systemd timer with the same 5-minute cadence works equally well.

#### Mode (Automatic / Manual)

The update **mode** is chosen in the server's **Settings → Updates** card. The same `*/5` cron runs in both modes — only what it *does* per run differs:

- **Automatic** — every cron run compares digests and **deploys** whenever `:latest` differs from the running container. The server tracks each release within minutes, fully unattended.
- **Manual** — every cron run only **polls** the `pending-update` flag written by the **"Update now"** button in the dashboard. No flag → it does nothing (no recreate, no churn). When you click "Update now", the flag is set and the next cron run (within 5 minutes) performs the deploy. This is why `*/5` is mandatory even in Manual mode: a slower interval delays your manual trigger by the full cron period.

**Automatic rollback:** before each recreate, `update.sh` tags the running image as `<image>:rollback` (e.g. `registry.activ8.dev/callmetechie/gatecontrol:rollback`). If the new image does not become healthy within `GC_WAIT_TIMEOUT`, it points `:latest` locally back at that image and recreates the container from it without pulling (`docker-compose.yml` stays unchanged). The dashboard then shows "Update … failed — previous version restored", and the script exits 1. The failed image ID is stored in `data/.auto-update-bad-image`; in Automatic mode that image is skipped until a newer `:latest` is published, so a broken release is not redeployed every 5 minutes. In Manual mode, "Update now" deliberately tries it again. If the rollback fails as well, the script exits 4, the dashboard shows "Update and rollback failed", and you have to step in (`docker compose ps`, `docker compose logs gatecontrol`). The `:rollback` tag keeps exactly one previous image on disk; the dangling-only prune never removes it.

**Maintenance window (Automatic mode):** in Settings → Updates you can restrict automatic deploys to a time window, e.g. 03:00–05:00 in `Europe/Berlin` (a window may span midnight, e.g. 23:00–02:00). The server writes it into `data/.auto-update-config.json`; outside the window `update.sh` still pulls the new image, logs `outside maintenance window` and reports the state `waiting_window` — the deploy happens on the first cron run inside the window. "Update now" deploys immediately regardless of the window. The time zone is read from the host's tzdata (`/usr/share/zoneinfo`); without it `date` falls back to UTC and the script logs a warning. The window needs the `update.sh` of GateControl 1.126 or newer — an older script ignores it and keeps deploying at any time.

**Database snapshot before migrations:** when a new version has to migrate the database, GateControl first copies it to `data/backups/pre-migration/gatecontrol-v<from>-v<to>-<timestamp>.db` (owner-only, the last 3 are kept; download under Settings → Backups). If that copy fails (disk full, permissions), the container does not start and `update.sh` rolls back to the previous image. Emergency exit: `GC_SKIP_PRE_MIGRATION_BACKUP=1` in `.env`.

Tunables (environment variables): `GC_IMAGE`, `GC_CONTAINER`, `GC_WAIT_TIMEOUT` (default 150 s), `GC_UPDATE_LOG`, `COMPOSE_DIR`.

#### Upgrading from an older `update.sh`

If you already run `update.sh` from cron from a previous GateControl version, you must **replace it once** with the current (mode-aware) version shipped with this release. The older script does not understand the Automatic/Manual mode or the `pending-update` flag. Until you swap it in, the dashboard shows a **`mode_mismatch`** warning and **Manual mode will not actually take effect** — the stale script keeps deploying (or skipping) regardless of the mode you selected in Settings. Copy the new `update.sh` into the deployment directory and the warning clears on the next cron run. The same applies to the maintenance window (1.126): replace `update.sh` once, otherwise the window has no effect.

### Manual update

```bash
cd /opt/gatecontrol
docker compose pull      # registry.activ8.dev: needs the docker login from §3 "Image source" once
docker compose up -d
```

Downtime is roughly 10–30 seconds while the container restarts and Caddy re-reads its persisted state. No data migration is ever required — migrations run automatically on container start, with per-step commits so a failed migration does not roll back successful ones.

### Verify after update

```bash
curl -s http://127.0.0.1:3000/health | jq .version
```

The version string should match the tag you pulled.

---

## 12. Migration from older setups

If you have an older GateControl install with a **named Docker volume** (the historical default), you can migrate to the recommended `/opt/gatecontrol/` layout with a ~15-second downtime. Named volumes are invisible to the host filesystem and make backups awkward; bind-mounts fix that.

If the installation already sits in the right folder and only `/data` is still in the volume, moving it in place is simpler: [guide, FAQ “Move the server data from a Docker volume to ./data”](docs/guide/07-faq.md#move-the-server-data-from-a-docker-volume-to-data). Until the move `update.sh` detects the volume by itself and works with it (note `NOTE: /data of 'gatecontrol' is the Docker volume …` in the update log).

Steps:

```bash
# 1. Verify source volume
docker inspect gatecontrol --format '{{range .Mounts}}{{.Type}} {{.Source}}{{"\n"}}{{end}}'
# if "volume <path>" appears, proceed. If "bind <path>" already — you are done.

# 2. Prepare new location
mkdir -p /opt/gatecontrol
cp /path/to/old/.env /opt/gatecontrol/.env
cat > /opt/gatecontrol/docker-compose.yml <<'EOF'
services:
  gatecontrol:
    image: registry.activ8.dev/callmetechie/gatecontrol:latest   # without a licence key: ghcr.io/callmetechie/gatecontrol:latest
    container_name: gatecontrol
    network_mode: host
    cap_add:
      - NET_ADMIN
    volumes:
      - ./data:/data
    env_file:
      - .env
    restart: unless-stopped
    logging:
      driver: json-file
      options:
        max-size: "10m"
        max-file: "3"
EOF

# 3. Stop old, copy data, start new (brief downtime)
cd /path/to/old  # where the old docker-compose.yml lives
docker compose down

mkdir -p /opt/gatecontrol/data
VOL_PATH=$(docker volume inspect <old-volume-name> --format '{{.Mountpoint}}')
cp -a "$VOL_PATH"/. /opt/gatecontrol/data/
chown -R 101:102 /opt/gatecontrol/data

cd /opt/gatecontrol
docker compose up -d

# 4. Verify
docker inspect gatecontrol --format '{{range .Mounts}}{{.Type}} {{.Source}}{{"\n"}}{{end}}'
# should now show: bind /opt/gatecontrol/data
curl -s http://127.0.0.1:3000/health | jq
```

Keep the old named volume around for at least 24 hours as a fallback. Once you are confident the new setup works, remove it:

```bash
docker volume rm <old-volume-name>
```

---

## Getting help

- **Bug reports / feature requests:** [GitHub Issues](https://github.com/CallMeTechie/gatecontrol/issues)
- **Security reports:** see [SECURITY.md](SECURITY.md)
- **Discussions:** [GitHub Discussions](https://github.com/CallMeTechie/gatecontrol/discussions)

When filing an issue, include the output of:

```bash
docker compose ps
docker compose logs --tail 200
curl -s http://127.0.0.1:3000/health
```

and redact any sensitive values (passwords, tokens, private keys) before posting.
