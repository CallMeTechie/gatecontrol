# 7. FAQ and troubleshooting

[← Updating an existing gateway](06-updating-a-gateway.md) · [Contents](README.md)

## General

### Where do I find the logs?

**Server** (on the server as root):

```bash
cd /opt/gatecontrol
docker compose logs --tail 200 gatecontrol
```

The update log is in `/var/log/gatecontrol-update.log`. The interface also has
“Logs & Monitoring”.

**Gateway on the Synology:** Container Manager → “Container” →
`gatecontrol-gateway-gateway-1` (or `…-edge-1`, `…-mqtt-1`) → “Log”.

**Gateway on Linux/Docker:**

```bash
cd /opt/gatecontrol-gateway
sudo docker compose logs --tail 200 gateway
sudo docker compose logs --tail 200 edge
```

**Raspberry Pi image** (via SSH):

```bash
journalctl -u gatecontrol-gateway -b
sudo docker compose --project-directory /opt/gatecontrol-gateway logs --tail 200 gateway
```

Without SSH: put the card into the PC and read `bootfs/gatecontrol/STATUS.txt`.

**In GateControl:** open the gateway → tab “Edge plugins” → “Gateway log”; for a
single plugin “Log”.

The log of gateway updates is on the device in `gateway-state/update.log`.

### May I share passwords or files in chats or tickets?

No. **Never** share the server's `.env`, a `gateway.env`,
`gatecontrol-setup.zip` or `gatecontrol-gateway-nas.zip` – not even parts of
them. They contain passwords, tokens and the tunnel keys. Black out passwords,
tokens and keys in logs before you share them. If something got out anyway:
change the admin password and create a new set-up file for the gateway (the old
one is then no longer valid).

### Removed the last passkey or 2FA: why do I have to wait?

If you remove your last passkey or your 2FA yourself, your password is enough for
sensitive things only after **24 hours**. This way nobody at your open browser can
first switch off the protection and then change everything.

Locked until then:

- remote maintenance over SSH,
- user management: new administrators, roles, passwords of others, resetting 2FA
  and passkeys,
- restoring backups,
- setting up or changing the company sign-in (directory),
- API keys with full access,
- in the AI assistant: approving plans you did not ask for in the same login, and
  lifting the emergency stop.

You can still sign in and change your own account.

**Tip:** new phone? First add a **second passkey** and wait 24 hours, because a new
one counts here only after that. Then remove the old one.

**In a hurry?** **Another administrator** can do these things for you. If they reset
your 2FA or passkeys instead of you removing them yourself, your password counts at
once.

### How do I update a gateway?

Click “Update to …” on the gateway's card in GateControl. This needs auto-update
to be set up. New features that need more in the compose file (edge, home
cache) you have to add once by hand. All about it: [chapter 6](06-updating-a-gateway.md).

## Server

### “The server runs in UTC”

This message shows for a gateway in the tab “Features” (card “System”) under
“Local time”. The server lacks its time zone.

1. Add it to the server's `.env`:

   ```bash
   cd /opt/gatecontrol
   echo 'TZ=Europe/Berlin' >> .env
   ```

2. Apply it with `docker compose up -d` (not `docker restart`).

**Check:** `docker exec gatecontrol printenv TZ` shows your time zone. The
gateways take it over the next time they fetch their configuration.

### Why the time zone in `.env` and not in the compose file?

The server's `docker-compose.yml` passes `.env` to the container
(`env_file: .env`). All settings are in one place this way, and the compose
file stays as shipped. After a change to `.env` always run `docker compose up -d`
– `docker restart` does not pick up new values.

You do not set a time zone on the gateway. It gets it from the server (from gateway 1.22.0).

### “Auto-update not set up” although the schedule runs

Usually the server's data is not in the folder `/opt/gatecontrol/data` but in a
Docker volume (installations with an older `docker-compose.yml`). Check it:

```bash
docker inspect gatecontrol --format '{{range .Mounts}}{{.Type}} {{.Name}} {{.Source}}{{"\n"}}{{end}}'
```

- `bind … /opt/gatecontrol/data`: the data is in the right place. Check the
  schedule (`cat /etc/cron.d/gatecontrol-update`) and the log
  `/var/log/gatecontrol-update.log`.
- `volume gatecontrol_gatecontrol-data …` (or similar): a current `update.sh`
  detects the volume by itself and works with it. The log then says
  `NOTE: /data of 'gatecontrol' is the Docker volume …`. Get a current
  `update.sh` like this: `cd /opt/gatecontrol && curl -fsSLO https://dl.activ8.dev/callmetechie/gatecontrol/latest/update.sh && chmod +x update.sh`.
  In the long run the move to `./data` (next section) is simpler: then the `tar`
  backup from [chapter 2.10](02-server-setup.md#210-backup) includes the data too.

### Move the server data from a Docker volume to ./data

Older installations keep the data in the Docker volume `gatecontrol-data`
(Docker puts the project name in front, e.g. `gatecontrol_gatecontrol-data`).
The current `docker-compose.yml` uses the folder `./data`. The move takes about
a minute; during that time the server is not reachable. Nothing is deleted: the
volume stays as a fallback.

All commands on the server as root, in the folder with the `docker-compose.yml`
(here `/opt/gatecontrol`).

1. Note the name and location of the volume:

   ```bash
   cd /opt/gatecontrol
   docker inspect gatecontrol --format '{{range .Mounts}}{{.Type}} {{.Name}} {{.Source}}{{"\n"}}{{end}}'
   ```

   The line with `volume` names the volume (e.g. `gatecontrol_gatecontrol-data`)
   and its location (e.g. `/var/lib/docker/volumes/gatecontrol_gatecontrol-data/_data`).
   If it says `bind … /opt/gatecontrol/data`, there is nothing to do.

2. Stop the server:

   ```bash
   docker compose down
   ```

3. Copy the data (permissions and time stamps are kept). Use the location from
   step 1:

   ```bash
   mkdir -p data
   cp -a /var/lib/docker/volumes/gatecontrol_gatecontrol-data/_data/. data/
   ls data
   ```

   `ls data` shows among others `gatecontrol.db` and the folder `wireguard`.

4. Switch the compose file. Replace it with the current one or change the one line:

   ```bash
   cp docker-compose.yml docker-compose.yml.bak
   sed -i 's#- gatecontrol-data:/data#- ./data:/data#' docker-compose.yml
   grep -n ':/data' docker-compose.yml
   ```

   `grep` shows `- ./data:/data`. The entry `gatecontrol-data:` under `volumes:`
   at the end of the file may stay.

5. Start the server:

   ```bash
   docker compose up -d
   ```

6. Check:

   ```bash
   docker inspect gatecontrol --format '{{range .Mounts}}{{.Type}} {{.Source}}{{"\n"}}{{end}}'
   docker compose ps
   ```

   The first line shows `bind /opt/gatecontrol/data`, `docker compose ps` shows
   `(healthy)`. Log in: routes, peers and gateways are there as before.

If something goes wrong: `docker compose down`, `cp docker-compose.yml.bak docker-compose.yml`,
`docker compose up -d` – the server runs with the volume again.

Only when everything has been running for at least a day may you delete the
volume (`docker volume rm gatecontrol_gatecontrol-data`, name from step 1).

### “event loop was blocked” in the log

The server did nothing else for a few seconds – gateways, apps and the web
interface wait meanwhile. The line names what ran in that time:

- `tasks`: background jobs (e.g. `plugins.mediaAreas`, `home.staleOffers`),
  start steps (`boot.*`), requests (`GET /api/v1/…`, ids as `:id`) and plugin
  calls (`plugin <id> <call>`) with the time they held the server, and
  process starts (`spawn <program>`). Entries marked `(async)` or
  `(still running)` only ran in that time – they may just have waited (for a
  program, the network); the cause is usually listed before them, without a
  mark.
  An entry `db <statement>` is a statement of the server's database (without
  its values) in which it waited that long – for the disk, or for another
  program to release the database.
- `requests`: requests and plugin calls that were open in that time –
  candidates when `tasks` names nothing that fits. The time is the time
  **within the stall**: a call open during the whole stall shows exactly its
  length – even when it only waited. A plugin's `db.query` names its
  statement without values
  (`plugin gatecontrol-mail db.query SELECT … WHERE user_id = ?`).
- `blockedBy`: `cpu` – the server computed in that time itself (`mainCpuMs`
  near `blockedMs`); `waiting` – it waited, mostly for the disk or memory
  (`diskReads`, `majorFaults` high) or because no CPU core was free
  (`processCpuMs`: all threads together).

- `diskSyncMs`: how long the disk last took for one small write. `waiting`
  with `diskSyncMs` from about 50 ms: the server waited for the disk (see
  “The disk is slow to write”).

Plugin statements that run 200 ms or longer are summed up per plugin for
5 minutes in one line “slow plugin database statements”: the count (`slow`),
how many were writes (`writes`), the longest time (`maxMs`) and the most
frequent statements without their values. They run in a thread of their own
and do not stop the server – but when they read large parts of the database,
they slow the disk for everyone. Almost only writes: it is the disk, not the
plugin.

**Looking at the database from outside** (`sqlite3` in a shell, a backup
tool that opens the file): reading does no harm – large queries use the same
disk, though. A program that writes or leaves a write transaction open
(`BEGIN IMMEDIATE`, an `UPDATE` without `COMMIT`) stops the server: each of
its writes then waits up to 5 seconds and fails with “database is locked”;
the log shows `db <statement>: 5000 ms`. So open it read-only and leave
nothing open: `sqlite3 -readonly data/gatecontrol.db` (in GateControl's
folder), then first
`PRAGMA query_only=ON;`. For a copy use GateControl's backup, do not copy the
file.

The jobs with many entries (Drive areas on a storage target,
the home cache of the gateways with thousands of previews, backups) work in
small pieces, and the database writes its log back in a thread of its own.
If the message still comes often, copy the whole line (with `tasks`,
`requests` and `blockedBy`) and the “slow plugin database statements” lines
next to it into a ticket.

### The disk is slow to write

At the top of **Logs & Monitoring**: “GateControl’s data disk is slow to write
(avg. … ms per write …)”. Every 2 minutes GateControl measures how long the
disk takes until a small write is really stored. The hint appears when that
takes 50 ms or longer on average over half an hour, and goes away by itself
when it is fast again. An SSD takes 1–5 ms, a hard disk 10–30 ms.

Every change – a device reports in, a calendar is synced, a lock reports its
state – waits for it. Since 1.255.0 the plugins write so that not every change
waits for the disk; GateControl saves their databases in the background, one
after the other, without a write waiting for it. A slow disk still slows down
backups, updates and large plugins.

What helps:

- put GateControl’s `/data` folder on an **SSD** (on a NAS: an SSD volume or
  an SSD cache for the volume),
- **not** on a network share (SMB/NFS), an SD card or a USB stick,
- **not** on a NAS volume that is very busy at the same time (backups, disk
  checks, a RAID rebuild, downloads, many cameras),
- on a NAS with hard disks: check whether a disk check, a RAID rebuild or a
  backup is running – then the hint is temporary.

The hint is only a hint – GateControl keeps running. The measurement can be
switched off with `GC_DISK_PROBE=off`.

What can be lost: the databases of GateControl and the plugins write their
changes to a log first and bring them onto the disk in batches. If
GateControl crashes, nothing is lost. On a power cut the changes of the last
seconds (at most 30 s for the server) can be missing – the database stays
intact.

### “malformed request body” in the log

Someone sent GateControl a body it cannot read. The line is a warning, not a
fault of the server: the request got a 4xx error (mostly 400 `invalid_json`)
and nothing ran. It names the method, path, address (`ip`), the kind
(`type`) and the length of the body (`length`) – never the body itself, which
is often an attack.

- `entity.parse.failed`: not valid JSON. From a foreign address to paths like
  `/run`, `/api/…` or `/` almost always a scanner probing for holes in other
  software.
- `entity.too.large`: larger than allowed (1 MB, less for gateway and app
  calls).
- `encoding.unsupported` / `charset.unsupported`: an encoding no program of
  GateControl sends.
- `request.aborted`: the connection broke before the body arrived (e.g. a
  phone losing its signal).

At most one line per kind and 5 minutes reaches the log; `repeated` says how
many came since the last line. Invalid JSON and unknown encodings count for
the IP block (source “Probing unknown paths”) too: every ten from
one address are one failure. Own addresses, the VPN and the “never block”
list never count. If the line comes from one of your apps or a gateway, the
fault is there – copy the line into a ticket.

### The container does not start or the certificate does not come

- `GC_ADMIN_PASSWORD is not set or still default`: `.env` still says
  `changeme`. Enter a real password, `docker compose up -d`.
- `127.0.0.1:53 is already bound`: another DNS service runs on the server.
- `unable to fetch certificate`: the A record does not point to the server yet
  or port 80 is closed. The server retries by itself.

In detail: [INSTALL.md §9](../../INSTALL.md#9-troubleshooting).

### A program of your own no longer reaches guacd or ClamAV of GateControl

guacd (port 4822, for remote access) and “ClamAV on this server” (port 3310)
belong to GateControl: only GateControl itself reaches these services. A program
of your own on the server that does not run as root gets no answer there.

- **Best** set up a service of its own on another port for your program.
- **Switch it off** with `GC_LOCAL_SERVICES_GUARD=0` in `.env`, then
  `docker compose up -d`. Then every program on the server reaches these services.

**Check:** Under “Security”, “Remote access and virus scanner on the server” says
what holds.

### GateControl cannot be reached after a restart: port 443 is taken

Another program on the server uses port 443 or 80, for example nginx or Apache.
GateControl goes on trying by itself, every 30 seconds while the port is taken.

1. See on the server which program it is: `sudo ss -ltnp 'sport = :443'`
2. Stop this program or set another port there.
3. Wait a minute. You do not need to restart anything.

If the log of the container (`docker logs gatecontrol`) says nothing about a
taken port, it says what else is missing. After a minute without a web server the
administrators get an e-mail, when e-mails about low resources or about the web
server are switched on.

**Check:** The sign-in page opens.

### The IP block locked me out myself. Why?

**Settings › Security › IP block** shows the reason under the addresses blocked
right now, and so does the log; for “Probing unknown paths” also the five most
frequent names and paths (without the query, ids replaced by “…”). While the
block lasts you reach GateControl through the VPN and lift it there. Short
blocks end by themselves after 10 minutes.

What counts as probing: typical probe paths such as `/.env` at once, otherwise
every ten **different** paths that do not exist. The same path counts only once
within the time window. Not counted is what signed-in people and devices ask
for, what services answer with 404 themselves (missing pictures) and what
browsers and mail programs ask for on their own (`favicon.ico`, `autodiscover`).

Gateways and apps with valid access reach GateControl from a blocked address
too. Signing in, pairing and redeeming codes does not work from there. When an
administrator signed in from the address within the last 7 days, even a short
block sends a notification.

### Failed login with a stranger's e-mail address in the log

The log says `Failed login for user: …` with a name or e-mail address you do
not know and that has no account. That is almost always an automated attempt
with credentials from a data leak ("credential stuffing") – nobody has your
password, and there is no account that could be affected. Its details then
say `unknownUser: true`.

The account lockout does not help here: there is no account to lock. That is
what the **IP block** is for (Settings › Security › IP block). It counts the
failures of one address over every entry point together and blocks it after
10 failures within 10 minutes. An unknown user name counts several times –
setting **"Unknown user names count"**, **triple** by default. With 10
failures the 4th attempt with an unknown name already blocks. This applies to
the GateControl login, the login from the portal, the sign-in in the apps and
the logins of protected routes – there also when someone asks for an e-mail
code for an address that has no access to the route. A wrong password of an
existing account, a wrong second factor and a wrong or expired e-mail code
count once. The log shows such failures of a route as `route_auth_failed`
with the route, the masked address (`s***@example.com`) and the IP.

Whoever signs in sees no difference: the answer is the same for unknown and
known names, so nobody can find out which accounts exist. With the e-mail code
login every address sees the same sentence: "If this address has access to
this page, we have sent you a code." Only the address with access really gets
a mail. If you often mistype
your own name, set it to "twice" or "once", or add your network under
**"Never block"**. Addresses in the VPN and in your own network
are never blocked anyway.

**Check:** in the list "Blocked right now" such addresses say "sign-ins with
unknown user names".

### What is in the backup?

GateControl has five kinds of backup. You find them all under “Settings” →
“Backups”:

| File | When it is made | What is in it |
|---|---|---|
| `gatecontrol-v…-v…-….db` (“Copies before updates and before a restore”) | before every update that changes the database | a copy of GateControl's database as it was before the update. No plugin data. For emergencies only; restoring it is a manual job. |
| `gatecontrol-restore-v…-….db` (in the same place) | every time before a backup is restored | a copy of GateControl's database as it was before. Plugin data and accesses for Claude Code are not in it. If the copy fails, GateControl does not restore anything. |
| `gatecontrol-….json` (“Local backup files”) | on schedule or with “Back up now” | everything you need for a restore: devices, routes, users, settings and the plugins with their databases and files (up to 512 MB). Passwords and keys stay encrypted. |
| `gatecontrol-before-restore-….json` (“Local backup files”) | every time before a backup is restored | the same as `gatecontrol-….json`. With it you get back to the state before on the page. Some things come back only with the copy of the database, by hand: further settings at home such as cameras, printers and Wi-Fi guard, passkeys and connected accounts of gateways and people that were not in the backup you restored. The last two are kept; scheduled backups are never deleted for them. If this backup fails, the page asks whether to go on with the copy of the database only. |
| `gatecontrol-….gcbk` (“Off-site”) | after every automatic backup, on your NAS or in the cloud | the same `.json`, compressed and encrypted with your passphrase – that is why it is much smaller. Optionally with GateControl's key, so a new server can read it. |

The **settings of the home network** are in it as well: DNS filter with profiles and times, devices
with names and people, address assignment, house failover and backup line, without passwords. In
the local files this can be read; the off-site copies are encrypted.

When you restore, you choose for every home network what holds afterwards:

- **“Leave it as it is today”** is chosen already. Nothing changes.
- **“From the backup”:** profiles of the DNS filter and devices are at once as they were then. The
  preview names before what goes, what opens and which device belongs to somebody else then.
  Whether the DNS filter is on stays as today. What was there before can be brought back for a
  week: “Gateways” → your gateway → “DNS filter”.

**Address assignment, house failover and backup line** are never changed by the restore itself. If
they were different then, you decide afterwards: “Gateways” → your gateway → “Backup line & DHCP” →
“From the backup”. It says what changes and what does not fit any more. “Take over…” sets it up
that way, “Discard” leaves everything as it is today. Nothing is switched on or off by it. The
backup line holds for three minutes on trial first: unless you press “Works for me”, GateControl
puts it back by itself. With address assignment and house failover, devices take the change over
little by little.

**Back to where you were:** restore the backup from before (`gatecontrol-before-restore-….json`) and
choose “From the backup” for the home network again. DNS filter and devices are as before then. The
exception: if a device belonged to different people on your gateways, or a person was locked, it may
belong to somebody else afterwards. Have a quick look at the device list then. What you
had taken over at the gateway already, you take over back there once more. If a gateway was gone
in between, you switch DNS filter, address assignment, house failover and backup line on again there
yourself, the address assignment first: the house failover needs it.

A gateway that does not exist today gets DNS filter and devices from the backup. The filter and
everything else stay off there until you switch them on.
If a gateway that is new hands out the addresses, switch the address assignment (DHCP) on in the
home router first.

**Not in it:**

- **Wi-Fi guard, cameras and printers** of the home network;
- the files of Drive and plugins on a **storage target** (NAS, cloud) – they
  stay there, the backup only knows their list;
- short-lived data such as sessions, logs, login attempts and traffic
  statistics;
- **plugin media** (photos, receipts …), unless you switch on “Plugin media
  in backups” under “Plugins” → “Security & upload” (up to 128 MB);
- parts of a plugin that no longer fit into the backup or could not be read.
  Then the list says “⚠ Not complete: …” with the plugin's name, and the
  dashboard shows an entry under “Problems”. Delete what you no longer need
  in the plugin and make the backup again. Until then, download the last
  complete backup (without ⚠) and keep it. Before the download you confirm with
  your passkey or 2FA code, without either with your password.

**Before you restore:** afterwards everything is as the file says. Devices you deleted since
then get back into the VPN. Delete them once more. Locked devices and accounts stay locked
if GateControl recognises them in the backup. The preview names all others. It also names who
becomes administrator again and what is reachable from the internet again. Devices keep the
access they have today.

On the same server time rules, profiles, passkeys and connected accounts (such as Google) stay
as they are today. If you restore because a stranger had access, go through the passkeys and
connected accounts of your users afterwards.

**Check:** under “Local backup files” the newest backup has no ⚠; for the
off-site target “Test restore” reports no warning.

### “There are files on the storage target already”

When the folder of an area has files GateControl does not know, it asks you
before anybody sees them. You only learn how many there are, how large they
are and the date of the newest one.

- **Take the files over:** they appear in the area. Everybody with access to
  it sees them.
- **Put them aside and start empty:** the folder gets another name on the
  storage target, with today's date. Nothing is deleted. You find the name
  below the area afterwards.

When an area says “Waits for your decision”, GateControl found the files only
later, for example after an older backup was restored or because the NAS was
off. New files stay on the server until you decide, so keep an eye on its free
space.

### “Files are missing” at a storage target

Once a week GateControl checks whether all encrypted files are still on the
storage target. What is missing there and still on the server is uploaded
again. Nothing is deleted.

- **“… are neither on the storage target nor on this server”:** click **Show
  the names**. On the NAS they have encrypted names. So bring back the whole
  folder of the plugin from a backup of your NAS, without writing over what is
  there, and click **Check now**. You only see the names of your own files.
  Other people find theirs in the portal under **My profile**.
- **“I know about it”:** until you click this, the server keeps all copies of
  this area, even when the cache is full.
- **“Is the right disk mounted?”:** GateControl does not find a single file
  there. Check the disk first. Only click **The disk is right, upload again**
  when it really is the right one.

### Off-site backup to a NAS behind the VPN

Message when testing an off-site backup target, e.g. `WebDAV PROPFIND failed:
connect ECONNREFUSED 89.163.231.212:5006`, followed by “The address points to
this GateControl server itself”: the NAS's name (`nas.example.com`) points at
the GateControl server – from outside you reach the NAS through a GateControl
route, but GateControl itself finds nothing on port 5006 at its own address.

How to fix it (as for Drive's storage target):

1. Settings → Backups → edit the target (or a new one: WebDAV).
2. **Connection**: “Through a VPN device” and the gateway in the home network
   (e.g. “Home Gateway (10.8.0.8)”), **Port** the NAS's WebDAV port
   (Synology: 5006 for https). Or “Through a route” and an L4 route to the
   NAS – it may stay internal only.
3. The **URL** stays `https://nas.example.com:5006/…`: it sets the path, the
   host name and the name the certificate is checked against.
4. **Save.** The test that follows remembers the NAS certificate (“NAS
   certificate remembered”) – you no longer need a PEM file. If “Test” shows
   “The NAS identifies itself with its own certificate” instead, click “Trust
   this device”.

If the NAS is already a storage target for Drive: choose “Take over a storage
target from Drive/plugins” at the top of the dialog. URL, user, connection
and certificate are filled in, the password is copied once when you save.
Give the URL its own sub-folder (e.g. `…/GateControl/Backups/`), so the
backups do not end up between Drive's files. SMB, SFTP and S3 have the same
“Connection” choice.

If you change the address, the connection or the user later, enter the password
again: GateControl only sends a stored password to the place you entered it for.
A new certificate or another folder does not change that.

### Where has the page “Internal DNS” gone?

The page no longer exists. The name of a device now stands with the device
itself: under “Devices” → “Peers / Clients” on its card, for gateways in the
head of the page. Which ending the names use is set under “Settings” →
“VPN & network” → “Names in the VPN”; the “State of the names” is there too.
Old bookmarks of the page lead there. This applies from server **1.271.0**.
More:
[2.11 Names in the VPN](02-server-setup.md#211-names-in-the-vpn).

### A device does not use “DNS servers for peers”

The setting is under “Settings” → “VPN & network”. It holds for all devices without DNS
servers of their own. Check in this order:

1. **Does it say “Does not apply to … devices yet” there?** Then press “Apply now”.
   GateControl used to write the default of the server into every device when it was made.
   The setting therefore never held for these devices.
2. **Does the device have DNS servers of its own?** Open the device under “Peers / Clients”
   and empty the field “DNS Server (Override)” if it is to follow the setting.
3. **Does it use the GateControl app?** It takes a change over by itself. A device without
   the app needs a new WireGuard file or QR code.

Gateways always keep the default of the server.

> **With children’s devices:** If you enter other DNS servers than GateControl, the times and
> blocks of the DNS protection no longer hold in the VPN. GateControl warns you before.

### A device name in the VPN is not found

1. Open “Settings” → “VPN & network” → “State of the names”. If “Service” does
   not say “running”, restart the server container (`docker compose restart`
   in the folder of the server).
2. Look up what the device is called under “Devices” → “Peers / Clients” and
   copy the name with the button next to it. If it says “No name in the VPN”,
   give it one.
3. On a Windows computer with the GateControl app: the apps resolve the new
   ending from GateControl Pro **1.85.0** and Community **1.49.0**. With an
   older app use the name ending in `gc.internal`, or update the app. The
   Android app needs no update.
4. If the name is marked “stale”, it comes from a restored backup. It still
   applies. As soon as the device reports again, the mark disappears.
   If the device is called `wpad` or `isatap`, give it another name: these two
   are reserved.

5. The name is found, but nothing answers? Then it is probably the name of a
   gateway. Only the server reaches it; the interface says so below the name.
   For the NAS, the printer or the camera behind the gateway, create a route
   under “Services” → “Domains / Routes”, with the gateway as the target and
   the address of the device in the home network. More:
   [2.11 Names in the VPN](02-server-setup.md#211-names-in-the-vpn).

**Check:** On a device in the VPN, `ping` answers for the copied name.

### The browser warns at `home.gc.internal`

No certificate authority issues certificates for names like
`home.gc.internal`. The server therefore uses a certificate of its own, which
the browser only trusts once you confirm it on the device. That is harmless in
the VPN, but annoying.

Remedy: Choose an own domain under “Names in the VPN” and set up a certificate
for the zone under “Settings” → “VPN & network” → “Certificate for the names”.
The portal then runs under `home.vpn.example.com` with a certificate every
browser trusts; the apps (Android, Windows Pro from 1.85.0, Community from
1.49.0) open it there by themselves. Which names use the certificate is listed
in the card under “Used by”. More:
[2.12 A valid certificate for the names in the VPN](02-server-setup.md#212-a-valid-certificate-for-the-names-in-the-vpn).

### “Test” of the certificate for the names fails

The card shows what the provider reported at the failed item.

1. **Signing in at the provider:** The credentials were refused. Check them in
   the customer portal of the provider; with INWX and 2FA the 2FA secret is
   part of it.
2. **Zone found:** The public DNS servers do not know the domain, or with a
   forwarding the CNAME record `_acme-challenge.vpn.example.com` is still
   missing. New records often take a few minutes at the provider.
3. **Test record written:** The access may not create the record. Limited
   tokens must allow `_acme-challenge…` with type TXT.
4. **Publicly visible:** The record did not reach all name servers within 10
   minutes. Try again and set a longer waiting time under “Advanced”.
5. **Test record deleted:** Delete the record with the test value `gc-test-…`
   at the provider by hand.

**Check:** All five items have a tick.

## Setting up a gateway

### The assistant is still waiting after 10 minutes

- **Synology:** Is the project running in Container Manager? Is `gateway.env` in the folder `config`? Look at the log of `…-gateway-1`.
- **Raspberry Pi:** Is the set-up file in `bootfs/gatecontrol/`? Does the Pi have network? Read `STATUS.txt`.
- **Linux:** `sudo docker compose ps` and `sudo docker compose logs gateway`.
- **Proxmox:** The pairing code is valid for 10 minutes. Create a new code and run the command again.

Did you download the set-up file several times? Then only the last one is valid. Use exactly that one.

### “Bind mount failed: … does not exist” (Synology)

The compose file mounts a folder that does not exist on the NAS. Synology's
Container Manager does not create missing folders itself.

1. Read in the message which folder is missing (usually `gateway-cache` or `gateway-state`).
2. Create it in File Station in `docker/gatecontrol-gateway`.
3. Start the project again.

The NAS package from the current assistant already brings `config/`,
`gateway-state/` and `gateway-cache/`.

**Check:** The project starts without a message, all three containers run.

### “Your kernel does not support PIDs limit …” (Synology)

The full message reads “Your kernel does not support PIDs limit capabilities or
the cgroup is not mounted. PIDs limit discarded.” It shows on
`docker compose up` or in Container Manager, for example when you renew the
compose file ([6.3](06-updating-a-gateway.md#63-synology-renewing-the-compose-file)).

Harmless. The compose file sets a process limit (`pids_limit`) for the
containers `edge`, `mqtt` and – if chosen – `kameras` and `office`. It is an
extra protection: a container can only start a certain number of processes,
for example when a faulty plugin keeps creating new ones. The Synology kernel
lacks the pids controller for this. Docker drops the limit and starts the
containers normally.

The other layers of protection stay: `edge` and `office` run without network,
all four with a read-only file system (`read_only`), without privileges
(`cap_drop: ALL`, `no-new-privileges`) and with a memory limit (`mem_limit`).
`kameras` and `office` also get a smaller CPU share than the gateway. You do
not need to do anything.

**Check:** In Container Manager the containers are running, and the tab
“Edge plugins” shows “Connected since …”.

### “/dev/net/tun” is missing (Synology)

On the Synology the gateway needs the device `/dev/net/tun`. If it is missing,
the container `gateway` does not start and the message names `/dev/net/tun` –
the setup page does not exist yet then. DSM provides the device once the module
`tun` is loaded. This works without SSH:

1. “Control Panel” → “Task Scheduler” → “Create” → “Triggered Task” →
   “User-defined script”.
2. User `root`, event “Boot-up”.
3. Command: `insmod /lib/modules/tun.ko`
4. Select the task and choose “Run”.
5. Start the project in Container Manager.

With the event “Boot-up” this survives a restart of the NAS. Via SSH
`sudo insmod /lib/modules/tun.ko` works as well.

**Check:** The project starts, the container `gateway` is running.

### The setup page of the gateway does not open

The page `http://<address of the gateway>:8642` exists in the home network only.

1. Are you in the same network as the gateway (not through VPN, not mobile)?
2. Is the address right? It is the address of the Synology or the machine in
   the home network, with `http://` and port `8642`.
3. Is the container `gateway` running?
4. Is the gateway already connected and “Status page in the home network”
   switched off for this gateway? Then nothing answers there
   ([chapter 5](05-features.md#status-page-in-the-home-network)).
5. Does the browser say “421”? Then open the page with the IP address instead
   of a name.

**Check:** The page shows “Connect to GateControl” or “Connected”.

### The setup page says “Folder config not writable”

The compose file still says `./config:/config:ro`. Remove the `:ro` and
recreate the project – or take the current compose file from GateControl
([chapter 6](06-updating-a-gateway.md)). A gateway that already runs with a
`gateway.env` does not have to change anything: it keeps running, only “Renew
access” needs a new file there as before.

## Running gateway

### Gateway offline

The gateway no longer reports to the server.

1. Does the device have power and network? Does it reach the internet?
2. Is the container `gateway` running? (Logs: [above](#where-do-i-find-the-logs).)
3. Does the device reach the server at your domain and port 51820/UDP?

**Check:** The card under “Gateways” shows the gateway online again.

“Restarting” instead of “Offline”: the gateway stopped properly (restart of the
container or the device) and is expected back for ten minutes.

What visitors see meanwhile: the routes of a gateway in no pool show the page
“Home Gateway is offline” once it stops answering. With the first sign of life
of the gateway the page is gone again and the routes work as usual. In a pool
the reserve steps in instead.

### Gateway “degraded”

The gateway is connected, but its self-check reports a problem. The card
“Status” in the gateway's overview names the reason.

Most often: the gateway cannot open the listen port of a TCP route. The
card then shows the route, the port and the reason:

- **Port taken:** another service on the gateway's device already uses this
  port. Choose a different listen port in the route.
- **Permission denied:** choose a listen port from 1024 upwards.
- **Tunnel address not ready:** the gateway tries again with every heartbeat;
  this usually sorts itself out.

In a pool this applies to the reserve as well: it gets the routes of its
partner and opens their ports too. The addition “(reserve for …)” says whose
route it is.

No problem is the note “the target is this gateway itself and the target
service holds port …”: when a route points at the gateway's device with the
same listen and target port, the service answers there directly. The gateway
stays “online”.

If it only says “The gateway’s self-check reports a problem”, the gateway does
not report the reason yet – update it
([chapter 6](06-updating-a-gateway.md)).

**Check:** After changing the route the card under “Gateways” shows the
gateway online again within a minute.

### “Edge service missing”

The gateway's compose file lacks the services `edge` and `mqtt`. Bring it up to
date with [chapter 6](06-updating-a-gateway.md) – quickest with the button
“Download docker-compose.yml only” below the message (no new keys). On the Raspberry Pi image,
`settings.txt` says `EDGE=off` – change it to `EDGE=on` and restart. More:
[chapter 4](04-edge-and-smart-home.md#edge-service-missing).

If it says “No edge container on this gateway” instead, the gateway runs as a
Proxmox container without Docker ([chapter 3.5](03-gateway-setup.md#35-proxmox)).
There is no compose file to renew there: edge plugins and the MQTT broker need
a gateway with Docker, for example in a VM.

### “Compose file outdated” / “Network fence missing” / xt_owner

The compose file is from before gateway 1.23.0: the edge container still runs
in the host's network there and needs firewall rules for which the Synology
kernel would need the module `xt_owner`. Loading a module via SSH is no longer
needed – download the current file with “Download docker-compose.yml only”
below the message, in which the edge container has no network at all (for
“Network fence missing” update the gateway first). More:
[chapter 4](04-edge-and-smart-home.md#compose-file-outdated).

### “Edge cannot reach GateControl”

The edge container runs but cannot get to the server. If there is another
reverse proxy in front of GateControl (nginx, Traefik, CDN), it has to pass
WebSocket connections to `/api/v1/gateway/edge/ws`. More:
[chapter 4](04-edge-and-smart-home.md#edge-cannot-reach-gatecontrol).

### Your own proxy or tunnel in front of GateControl

Nginx, Traefik, a CDN or cloudflared can stand in front of GateControl. Let
them forward to `https://<server>:443`, not to port 3000.

- **What goes on working:** signing in, web addresses and the apps.
- **What does not work through the proxy:** everything that needs an address
  in the VPN. That is the portal and the
  access for Claude Code. GateControl only sees the proxy there, and takes an
  address the proxy names only for logs, blocks and the home network. Open
  GateControl through the VPN for these.
- **Port 3000** is open on the server itself only, for example for monitoring
  with `/health`. A tunnel that still points there goes on working. Failed
  sign-ins count for everybody together on that way, and GateControl no longer
  takes the name from `X-Forwarded-Host` there.
- The administration of the web server can only be reached inside the
  container.

### Home cache: “folder not writable”

The gateway cannot write to its folder `/cache`.

1. Does the compose file have the line `${GC_CACHE_DIR:-./gateway-cache}:/cache`?
   If not: [chapter 6](06-updating-a-gateway.md).
2. Does the folder `gateway-cache` exist next to the compose file (or the folder from `GC_CACHE_DIR`)?
3. Raspberry Pi: is the USB drive from `CACHE_DIR` mounted at start?

**Check:** The tab “Home cache” shows “on”.

### DNS filter: “Port 53 taken”

Another DNS service already runs on the gateway's device (e.g. the Synology
“DNS Server” package, Pi-hole or systemd-resolved). Stop it or move it to
another address. The gateway forces nothing and tries again every minute.

### After switching the DNS filter off the internet no longer works

The router still lists the gateway as DNS server. Clear the field in the router
and switch the devices' Wi-Fi off and on once.

### “LAN discovery is not enabled on your current plan”

The card “Discovered devices” (tab “Network”) and the device suggestions when
creating a route belong to the licence feature “LAN discovery”. Without it the
list stays empty and the scan button is off – this is not a fault of the
gateway. The network watch in the same tab does not depend on it.

### My home network has IPv6 only – what works?

A gateway without a private IPv4 address works for routes (also to targets
with an IPv6 address), the DNS filter, the home cache, the local AI in the home
network and the UPS status (an address like `fd00::10`). GateControl then
recognises “at home” by the private IPv6 addresses (`fd…`): the router has to
distribute such ULA addresses (on the FRITZ!Box in the IPv6 settings of the
home network: “Always assign unique local addresses (ULA)”), the gateway
reports its ULA network, and the app sends its own ULA address along. The
server evaluates this from this release on; an app that only sends IPv4
addresses still counts as away in an IPv6-only network.

Pools work as well: if a gateway fails whose route points at a service of its
own host (`127.0.0.1`), the reserve forwards to its private IPv6 address – the
reserve needs a gateway version that knows “home network with IPv6 only”,
otherwise the route shows the maintenance page until the gateway is back.
GateControl suggests gateways with a shared ULA network as pool partners.
“Device & software” shows the ULA address at “Home network” and – when the
gateway reports it – its name in the home network (e.g. `pi-keller.local`);
the setup page is then at `http://[fd00::…]:8642`.

These keep working with IPv4 only: network watch, presence in the Wi-Fi and LAN
discovery (they search an IPv4 subnet), the internet quality (targets and
router over IPv4), the MQTT broker and edge plugins in the home network,
Wake-on-LAN, printing & scanning and cameras. Switch them off in an IPv6-only
network – the internet quality would otherwise report a permanent outage.

### A UDP route through a gateway does not arrive

If the entry shows “no effect yet”, the gateway (or no gateway of the pool)
cannot do UDP yet – the gateway forwards UDP from version 1.40.0 on. Update
the gateway; the entry then works without another step
([chapter 5](05-features.md#routes-through-a-gateway-or-a-pool)). If nothing
arrives anyway: does the service at home really answer UDP on the target
port? Broadcast and multicast (LAN discovery, mDNS, SSDP) do not work over a
UDP route.

## DNS protection

### DNS protection: a site is blocked by mistake

Open “Settings” → “Plugins” → “DNS Protection” → “Lists & exceptions” → “Check
a domain”, enter the address and pick the device or profile. The result names
the list or the entry that blocks. “Allow for everybody” (or “Allow only in the
profile …”) makes an exception. For the moment “Suspend” helps – the
protection switches itself back on.
More in [chapter 5, DNS protection](05-features.md#dns-protection).

### DNS protection: a device is not filtered

Look at the plugin's tab “Devices”:

1. **“Own DNS”:** the device has a DNS server of its own – remove it under
   “Peers” at the device.
2. **“Excluded”:** take it back in with “Change profile”.
3. “Private DNS” in Android or a browser with its own DNS bypass the filter.
   “Block foreign DNS and DoT” (tab “Settings”) helps against that, but not
   against DNS over HTTPS.

Only devices connected by VPN are filtered. In the home network without VPN the
gateway's DNS filter is in charge.

### DNS protection: what happens when the filter fails?

The devices' internet goes on unfiltered. The server switches back to the
normal DNS servers within a few seconds and tries again every 2 seconds; once
the filter answers again, it filters again by itself. Meanwhile a red notice
(“Fallback”) is shown on the dashboard and in the plugin's overview. “Restart
the filter service” helps when it hangs.

### The Pi-hole integration was removed – what now?

Since version 1.268.0 GateControl no longer connects to Pi-hole. Nothing
dangerous happens on the update: the VPN devices use the normal DNS servers
again and keep resolving names – only nothing is filtered until you switch the
DNS protection on. The stored Pi-hole settings and credentials are deleted.

1. Install the plugin “DNS-Schutz” (“Settings” → “Plugins”).
2. Set it up ([chapter 5, DNS protection](05-features.md#dns-protection)).
   Pi-hole's lists are not taken over; enter your exceptions under “Always
   allowed”.
3. Your Pi-hole itself is not touched. Switch it off or keep it running for the
   home network.
