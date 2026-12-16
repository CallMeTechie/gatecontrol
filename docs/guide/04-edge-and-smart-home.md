# 4. Edge plugins and Smart Home

[← Setting up a gateway](03-gateway-setup.md) · [Contents](README.md) · [Next: Home gateway features →](05-features.md)

## What is edge?

Some plugins – for example **Smart Home** – need a part that runs right in your
home network. It finds devices such as Shelly or Tasmota there and talks to
them. GateControl calls this part the **edge part**.

Edge parts run on the gateway in their own isolated container called `edge`.
It has **no network of its own**: what it needs, the container `gateway` does
for it and checks every request. So an edge part only reaches devices in your
home network and GateControl – not the internet and not the tunnel. No firewall
rules or kernel modules are needed for that. On top comes a local **MQTT broker** in the container `mqtt`, where
devices report right in the home network, without a cloud.

As long as you do not switch edge on, both containers are idle.

### Requirements

- Gateway version **1.23.0** or later (edge without network; from 1.19.0 edge
  only works with a network fence, see [compose file outdated](#compose-file-outdated)).
- A gateway with Docker in **host network mode**: the Synology package from the
  assistant, the Raspberry Pi image or Linux with “Host (recommended)”. Bridge
  mode and the Proxmox installer have no edge container.
- The compose file contains the services `edge` and `mqtt`, `edge` with
  `network_mode: none`. Gateways from the current assistant have them. Replace
  older compose files with the button “Download docker-compose.yml only”
  ([chapter 6](06-updating-a-gateway.md)) – on the Synology too, nothing is
  needed via SSH.

## 4.1 Switching edge on

1. Install the plugin, for example “Smart Home”: “Settings” → “Plugins”.
2. Open “Devices” → “Gateways” and click your gateway.
3. Switch to the tab “Edge plugins”.
4. Click “Switch edge on”.
5. Look at the line at the top of the tab:
   - “Connected since …” – the edge container is connected to GateControl.
   - “Edge without network (isolated)” – the isolation is in place. With an
     older compose file it says “Network fence active (iptables)” or “(nft)”.
6. Under “Plugins with an edge part” switch the plugin on. A window shows the
   capabilities the edge part gets. Read them and click “Agree and switch on”.

**Check:** The plugin shows “running”. Instead of “Connected since …” there is
a reason? Then see [4.4](#44-status-messages-and-what-helps).

### Additional rights (optional)

Some plugins need a right only for one feature – the Smart Home plugin, for
example, needs the MQTT topics `zigbee2mqtt/#` once you use Zigbee2MQTT. A
plugin asks for such rights only when it needs them. From GateControl
**1.317.0**:

- The edge part keeps running **without** these rights. An update that only
  brings a new additional right switches nothing off – Shelly, Tasmota and the
  like keep running.
- When the plugin asks, the activity log shows “Plugin … asks for an additional
  capability on gateway …” with the way to the confirmation (at most once a day
  per gateway and right).
- At the plugin in the tab “Edge plugins” the section “Additional rights
  (optional)” lists each right as “confirmed”, “requested” or “not confirmed”,
  with “Confirm” or “Revoke”. A confirmed right applies to this gateway only.
- If a plugin has several additional rights (e.g. Tuya: TCP into the home
  network, UDP broadcast and the UDP ports 6666, 6667, 7000), the switch
  “Confirm all” with “(x of y confirmed)” sits below the list. Switching it on
  confirms every open right at once after one question; it is on as soon as
  all are confirmed. Switching it off revokes all of them. The per-right
  buttons stay – you can still revoke single ones afterwards.
- “Revoke” takes the right out again with the next sync; the gateway then ends
  the plugin's subscriptions on those topics.

For a confirmed MQTT topic to take effect on the gateway, the gateway needs a
version that knows additional rights from the plugin package. Older gateways
run the plugin as usual but refuse the additional topic.

**Check:** The right shows “confirmed” and the feature in the plugin (e.g.
Zigbee2MQTT devices) appears.

## 4.2 Switching the MQTT broker on

Only needed if devices such as Shelly, Tasmota or ESPHome should report via MQTT.

1. Open the tab “MQTT” of the gateway.
2. Switch on “MQTT broker in the home network”. The broker only starts when edge is on.
3. Under “Accounts” create **one account per device**. Anonymous access is blocked.
4. Enter the “Address” shown (port 1883) and the account in the device.

**Check:** The “Status” shows “running” and the number of connected clients goes up.
Below it the list “Connected clients” shows each client’s ID, account, IP
address, since when it is connected, the MQTT version and whether it uses TLS.
The account then shows “connected”.

**Each account may only use its own topics.** What an account may use is shown
in the column “Topics” of the account list (e.g. `tasmota/<account>/#`). A device
that reports on other topics stays connected – but the broker lets none of its
messages through.

**Tasmota:** create the account with the template “Tasmota” (topics
`tasmota/<account>/#`). In Tasmota under *Configuration › MQTT*:

- **Host:** the address shown, **Port** 1883
- **User/Password:** the account
- **Topic:** the account name (not `tasmota_%06X`)
- **Full Topic:** `tasmota/%topic%/%prefix%/`

With the default `%prefix%/%topic%/` Tasmota reports on `tele/…`, `stat/…` and
`cmnd/…` – the account lets none of that through. The account list shows the
matching command for the Tasmota console next to a Tasmota account, ready to copy
(`Backlog Topic <account>; FullTopic tasmota/%topic%/%prefix%/`).

**“sends on blocked topics”:** when a device is connected with its account but
nothing has arrived on the account's topics for over a minute, the account shows
**“sends on blocked topics”** instead of “connected” – typical for Tasmota with the
default full topic `%prefix%/%topic%/`, a topic that is not the account name, or a
Shelly with its default prefix. **“Fix”** lets the gateway set the topics in the
connected device: Tasmota gets topic = account and full topic
`tasmota/%topic%/%prefix%/`, a Shelly the prefix `shellies/<account>` (or
`devices/<account>`); the device then reconnects. If the device has a password,
the dialog asks for it – it is used for this one request only and not stored.
This needs an up-to-date gateway (otherwise “The gateway needs an update for
this”). Accounts for programs (e.g. Home Assistant with `tasmota/#`) are not
checked.

**Restarted?** After a restart of the gateway service the card also counts
clients that were connected before (“more clients without details”); they show
up in the list as soon as they reconnect. Until then the account shows “unknown”.

### Encrypted connections (TLS, port 8883)

In the home network port 1883 is usually enough. To encrypt the connection,
switch on “TLS on port 8883” under **“Encrypted connections (TLS)”** in the tab
“MQTT” – per gateway, off by default.

- Port 8883 comes **in addition**; port 1883 stays open. Devices without TLS
  keep working.
- The gateway creates the certificate itself (self-signed). It stays the same
  across restarts and updates.
- The card then shows the **fingerprint (SHA-256)** and “Copy the certificate
  (PEM)”. Devices that check the certificate are given the fingerprint or the
  certificate as their “own CA”. Enter the gateway’s address with port 8883 as
  the server in the device.

**Can my device do that?** Many Shelly and Tasmota devices cannot do TLS, or
only with effort: first-generation Shelly not at all, newer Shelly with an
uploaded certificate (“User CA”), Tasmota mostly only with a firmware build
that includes TLS. When in doubt the device stays on port 1883.

If it says **“Gateway update needed”**, the gateway is too old to create the
certificate itself – the switch is greyed out. After the
[update](06-updating-a-gateway.md) it can be switched on.

#### With the device certificate

If GateControl passes the device certificate on to this gateway (Settings ›
VPN & network › Certificate for the names › pass on to devices, tick the
gateway), port 8883 can take this certificate instead of the self-made one:
switch **“Use the device certificate”** in the same card, per gateway, off by
default. The switch exists from gateway 1.44.0.

- The broker is then called `mqtt-<gateway name>.geraete.<zone>`, e.g.
  `mqtt-gw-keller.geraete.vpn.example.com`. The card shows the address with port
  8883 to copy. One name per gateway, exactly one level below the device area –
  only that level is covered by the wildcard.
- Clients check chain and name like for a website and need neither a
  fingerprint nor a certificate of their own.
- Reachable in the home network (LAN address) and in the VPN (the gateway’s
  tunnel address). **Clients must be able to resolve the name:** in the VPN
  through the GateControl DNS (the name points to the tunnel address only while
  the switch is on), in the home network the router’s DNS must know it (an entry
  pointing to the gateway’s LAN address).
- The certificate is renewed automatically; the broker takes it without a
  restart, connected devices stay connected. If it is missing, expires or is no
  longer passed on, the gateway goes back to the self-made one (with the
  previous fingerprint).
- Devices that stored the fingerprint of the self-made certificate no longer
  connect while the switch is on – they then need the name instead of the
  fingerprint.
- Hints in the card: not passed on, no name in the device area, a device is
  already called `mqtt-<name>` (the device keeps its name), TLS off, or a TCP
  route uses port 8883 at the tunnel address (then home network only).

**Switching the devices over.** With the switch on there are two kinds of devices:

- **Devices that check the certificate** (chain and name, e.g. Home Assistant,
  Node-RED, most apps): change the address to the name
  `mqtt-<gateway name>.geraete.<zone>` with port **8883** and use the standard
  CA (the built-in root certificates) – no certificate of their own, no
  fingerprint.
- **Devices that can only check a fixed fingerprint** (many small smart home
  devices): switch on **“Second port for devices with a fingerprint (8884)”**
  (off by default, from gateway 1.45.0). Port 8884 then has the self-made
  certificate with the previous fingerprint; on the device **only change the
  port from 8883 to 8884**, address and fingerprint stay. The card shows the row
  “Port 8884 – self-made certificate” with the fingerprint (SHA-256) and the
  certificate (PEM) to copy.
- Port 8884 exists only while port 8883 has the device certificate. If the
  gateway goes back to the self-made one, 8883 has the old fingerprint again and
  8884 goes away. Renewing the device certificate does not drop connections on
  8884.

## 4.3 Where do my devices show up?

The devices show up **in the plugin**, on the left under “Home” →
“Smart Home” – not on the gateway page. The gateway page only shows whether
the edge part runs, and has its “Log”.

### Zigbee with deCONZ (Raspberry Pi)

If your Pi has a RaspBee II or ConBee, the assistant offers “Add to Smart Home”
in step 4. One click is enough: GateControl creates an internal route to deCONZ
(only reachable over the VPN), gives it to the Smart Home plugin, opens deCONZ
briefly (gateway 1.25.0+) – and the plugin fetches its key right away and creates
the gateway with the name of your GateControl gateway. The message says how many
lights and sensors it found. A gateway already connected in the plugin is only
updated. The same works in the tab “Radio” of the gateway, where you also switch
Zigbee on and off and pair devices
([chapter 5](05-features.md#radio-zigbee-bluetooth-thread)).

**From the status page of the gateway.** If you open the page of the gateway in
the home network (`http://<address of the gateway>:8642`), “Services on this
gateway” shows “Open Phoscon” for Zigbee and – as long as the gateway is not in
Smart Home yet – “Add to Smart Home ↗”. The button opens GateControl at the right
gateway in the tab “Radio”; after you sign in, GateControl asks once and adds it
after you confirm. The page in the home network changes nothing by itself. While
Phoscon still has its factory password, it shows a yellow hint to set one – do
that the first time you open Phoscon.

**If it does not work**, the message says why:

- *deCONZ did not give GateControl a key* – older gateways do not open deCONZ by
  themselves. Open Phoscon › Settings › Gateway › Advanced, click “Authenticate
  app”, then click “Add to Smart Home” again within 60 seconds.
- *The Smart Home plugin is not running / switched off* – switch it on under
  Settings › Plugins, then click again.
- *The plugin cannot reach deCONZ* – is the radio service (Zigbee with deCONZ)
  running? Wait a minute and click again.
- With an older Smart Home plugin (before 1.25.0) the plugin does not connect by
  itself yet: click “Connect Phoscon” in the plugin within 60 seconds.

**Replaced an old Phoscon device?** The easiest way is in the Smart Home plugin itself:
once the old gateway has been offline for two days, the page proposes “Replace gateway”.
In the dialog you connect the new gateway with one click (“Add to Smart Home” – the
same as here), start pairing with the time left and see the newly found devices, which the
plugin matches to the old entries by their Zigbee address (IEEE) – names, rooms, owners
and logic chains stay. With gateway 1.62.0+ you can also reset lamps nearby over
Touchlink there. This needs GateControl 1.354.0 and Smart Home 1.27.0; otherwise use the
tab “Radio”. By hand: add the new gateway the same way – it joins as one more gateway.
If you deleted the old device's route, its access target in the
plugin reads “Route deleted (#…)”; the other gateways keep their target. Delete the
old gateway in the plugin itself. “Import again” under “Data of the built-in
integration” replaces **all** gateways, devices, owners and rules of the plugin with
the old state – the new gateway too. If you no longer need the old data, choose
“Stop offering the old data” there.

**Check:** The Zigbee devices show up in the Smart Home plugin.

## 4.4 Status messages and what helps

If the tab “Edge plugins” shows one of the following reasons instead of
“Connected since …”, do this. Next to the reason there is also a link “Guide”.

### Gateway offline

The gateway no longer reports at all. The edge part starts as soon as it is back.

1. Does the device have power and network?
2. Is the container `gateway` running? (Synology: Container Manager →
   “Container”; Linux: `sudo docker compose ps`; Pi: `bootfs/gatecontrol/STATUS.txt`.)
3. Look at the log of the container `gateway` (see [chapter 7](07-faq.md#where-do-i-find-the-logs)).

**Check:** The gateway's card shows it online again.

### Edge service missing

The gateway runs, but its compose file lacks the service `edge` (or the service
`gateway` lacks the volume `edge-run`). This is typical for gateways set up
before edge existed.

- **Synology / Linux:** Bring the compose file up to date. Below the message is
  the button “Download docker-compose.yml only”: it fetches the current file
  without new keys and shows how to put it in place (Synology: create the folder
  `gateway-cache`, stop the project, replace the YAML, rebuild the project).
  In detail: [chapter 6](06-updating-a-gateway.md).
- **Raspberry Pi image:** `settings.txt` says `EDGE=off`. Change it to
  `EDGE=on` and restart the Pi.

**Check:** The reason disappears and “Connected since …” shows.

### Edge container not running

The service `edge` is set up but does not report.

1. Is the container `edge` running? Synology: Container Manager → “Container” →
   `…-edge-1`. Linux: `sudo docker compose ps`.
2. Look at its log (Container Manager or `sudo docker compose logs edge`).
3. If the service `gateway` lacks the volume `edge-status`, the report is
   missing as well. Then [chapter 6](06-updating-a-gateway.md) helps.

**Check:** `…-edge-1` runs and is “healthy” after about a minute.

### Compose file outdated

The compose file is from before gateway 1.23.0: the container `edge` still runs
in the host's network there and therefore needs a network fence made of
firewall rules. The gateway could not set it – on the Synology the kernel
usually lacks the module `xt_owner`. Without it no edge part starts. The
gateway itself (routes, tunnel) keeps working normally.

The way out is the current compose file, in which `edge` has no network at all:

1. Click “Download docker-compose.yml only” below the message.
2. Put it in place as shown there (Synology: create the folder `gateway-cache`,
   stop the project, replace the YAML, rebuild the project). In detail:
   [chapter 6](06-updating-a-gateway.md).

The **Raspberry Pi image** practically never shows this (the Pi can set the
network fence). Otherwise a freshly written, current image helps.

**Check:** The tab shows “Edge without network (isolated)”, the edge parts run.

### Edge container outdated

The gateway updated itself (the view shows e.g. “Version 1.49.0”), but the
container `edge` still runs the old image – it uses the same image, but is a
service of its own in the compose file. An edge part that needs a newer
gateway then shows “Edge container outdated” with both versions (“Gateway
1.49.0, edge container 1.44.0”) instead of “gateway too old”. Usually the
`update.sh` on the device is from before the edge container and only renews
the service `gateway`.

1. Recreate the edge container:
   - **Synology:** Container Manager → “Project” → your gateway project →
     “Action” → “Build” (“Recreate”).
   - **Over SSH** in the gateway's folder: `sudo docker compose up -d --no-deps edge`.
2. Get the current `update.sh` so that future updates take the edge container
   along: in the gateway's view “More” → “Download update.sh”. Replace the old
   file in the folder of `docker-compose.yml` and make it executable
   (`chmod +x update.sh`). The task in the Task Scheduler or the cron line
   stays as it is.

**Check:** The note in the tab goes away, the plugin runs.

### Network fence missing

The same situation on a gateway **older than 1.23.0**: update the gateway first
(auto-update or [chapter 6](06-updating-a-gateway.md)), then get the current
compose file as under [compose file outdated](#compose-file-outdated). Loading a
kernel module by hand is no longer needed.

**Check:** The tab shows “Edge without network (isolated)”.

### Edge cannot reach GateControl

The edge container runs but cannot get through to the server.

1. Is the server reachable from the gateway at the address in `gateway.env`
   (`GC_SERVER_URL`, that is your `GC_BASE_URL`)?
2. Is there another reverse proxy in front of GateControl (e.g. nginx, Traefik
   or a CDN)? Then it has to pass **WebSocket connections** to
   `/api/v1/gateway/edge/ws`. Without an extra proxy there is nothing to do.
3. The container `edge` connects through the container `gateway`: hints are in
   the log of `gateway` (keyword `edge relay`) and of `edge`.

**Check:** “Connected since …” shows.

## 4.5 Plugin manuals and setup notices

From GateControl **1.241.0** every plugin that has one brings its own manual:
Settings → Plugins → *plugin* → tab “Manual”. It says what the plugin does,
what it needs, how to set it up step by step (including steps outside
GateControl such as the compose file or settings of a camera), permissions,
frequent questions and what is new in the installed version. Links lead to
sections, the table of contents sits beside the text (above it on a phone).
The manual comes anew with every plugin update.

When a plugin **needs your help** after an install or an update, GateControl
shows an amber notice:

- at the top of the plugin's page (on every tab) with “Read in the manual”
  and “Done”,
- as “Action needed” at the plugin in the list “My plugins”,
- as “Plugins need your help” on the dashboard.

Some notices clear themselves: when a gateway lacks, for example, the service
`kameras`, the notice names the gateway and offers “Download
docker-compose.yml”; once the service runs, it goes away. Others you mark as
“Done” when the work is done – that goes into the activity log with your name.

**Check:** the dashboard no longer shows “Plugins need your help”.

Continue with [chapter 5: Home gateway features](05-features.md).
