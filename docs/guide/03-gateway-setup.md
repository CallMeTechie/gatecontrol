# 3. Setting up a gateway

[← Setting up the server](02-server-setup.md) · [Contents](README.md) · [Next: Edge plugins and Smart Home →](04-edge-and-smart-home.md)

You always set up a gateway with the **assistant** in GateControl. It creates
the gateway, gives you the right files and shows live whether the gateway has
reported. Then follow the guide for your device:

- [3.2 Synology NAS](#32-synology-nas)
- [3.3 Raspberry Pi](#33-raspberry-pi)
- [3.4 Linux machine with Docker](#34-linux-machine-with-docker)
- [3.5 Proxmox](#35-proxmox)
- [3.9 Container gateways (CON10ER)](#39-container-gateways-con10er)

You keep track of where the gateways are with [locations](#36-locations). Rename,
switch off and remove: [3.7 Managing a gateway](#37-managing-a-gateway).

## 3.1 The assistant “Add gateway”

1. In GateControl, open “Devices” → “Gateways” on the left.
2. Click “Add gateway” at the top right.
3. **Step 1:**
   - “Name”: for example `NAS basement`. Allowed are letters a–z, digits,
     spaces, dot, hyphen and underscore (no umlauts, at most 63 characters).
   - “Location (optional)”: where the gateway is, for example “Home” or
     “Office”. Choose an existing location, “New location …” (name, town and,
     if you like, the address right below) or keep “No location”. More in
     [3.6](#36-locations).
   - “Where should the gateway run?”: “Raspberry Pi”, “Synology NAS”,
     “Proxmox” or “Other Linux machine”.
4. **Step 2** only exists for the Raspberry Pi (see [3.3](#33-raspberry-pi)).
5. Click “Create gateway and continue”.
6. **Step 3** shows the instructions for your device. Follow the section below.
7. **Step 4** waits for the gateway and ticks off: “Gateway created” →
   “… has reported” → “Tunnel is up” → “Hardware detected”.
8. Click “Done – to the gateway”.

You can close the assistant at any time, also while step 4 is waiting – the
set-up goes on on the device. The gateway reports to the server by itself;
GateControl does not search for it on the network and needs no IP address.
The gateway then shows as a card with “waiting for first start”. “Continue
set-up” shows the progress and takes you back to where you left off.

### The setup page of the gateway

On a Synology, on a Linux machine and on a Raspberry Pi with a LAN port there
is nothing left to download that contains access data. The gateway starts without an access file and, as long
as it is not connected, shows a page of its own in the home network:

```
http://<address of the device>:8642
```

There you enter two details from step 3 of the assistant:

- **Server address** – the address you open GateControl with, for example
  `gate.example.com`.
- **Setup code** – `XXXX-XXXX-XXXX-XXXX`. It is valid for 10 minutes and only
  once; “Create a new code” makes a new one.

After “Connect” the gateway fetches its access data itself, stores them in the
folder `config` and shows every step. The assistant in GateControl waits and
continues by itself.

Good to know:

- The page exists **in the home network only**. It does not answer from the
  internet or through the tunnel, and it never shows keys or access data.
- If the device lacks something (no internet, wrong clock, VPN device missing,
  folder `config` not writable), the page says what to do. On a Synology this
  does not hold for the VPN device: if `/dev/net/tun` is missing there, the
  container does not start at all and the page does not exist yet – see the
  [FAQ](07-faq.md#devnettun-is-missing-synology).
- Once connected, the same address only shows the state. This can be switched
  off per gateway: [Status page in the home network](05-features.md#status-page-in-the-home-network).
- At most 5 attempts in 5 minutes. After that it says “Too many attempts”.
- If the page says “… does not answer” or “There is no GateControl at …”:
  check the server address.

**The way before stays:** at the bottom of step 3 there is “Rather download the
file gateway.env (the way before)”. These files contain the access key of the
gateway. Every new download creates a new key – only the file downloaded last
is valid. If the gateway was already connected, the assistant asks first,
because the running gateway loses its connection otherwise. The Raspberry Pi
has its own steps ([3.3](#33-raspberry-pi)): the page at
`http://gatecontrol.local`, the set-up file for the Pi Zero 2 W. Proxmox is
set up as before ([3.5](#35-proxmox)).

**Check:** Under “Gateways” there is a card with the name of your gateway.

## 3.2 Synology NAS

You need DSM 7.2 or newer and the **Container Manager** package from the Package Center.

### Steps

1. In the assistant choose “Synology NAS” and click “Create gateway and continue”.
2. Step 3 shows the compose file. It contains no access data and is the same
   for every gateway. Click “As a package with folders (ZIP)” – the package
   `gatecontrol-gateway-nas.zip` brings the `docker-compose.yml`, the update
   script `update.sh` and the empty folders `config`, `gateway-state` and
   `gateway-cache`.
3. In DSM open **File Station** → folder `docker` and create a folder
   `gatecontrol-gateway` there.
4. Upload the ZIP file into this folder. Right-click the ZIP → “Extract” → into this folder.

   The folder now looks like this:

   ```
   docker/gatecontrol-gateway/
   ├─ docker-compose.yml
   ├─ update.sh
   ├─ config/
   ├─ gateway-state/
   └─ gateway-cache/
   ```

   > **Synology does not create missing folders.** If a folder the compose
   > file mounts is missing, the start fails with `Bind mount failed: … does not exist`.
   > The package brings `config/`, `gateway-state/` and `gateway-cache/`. If you
   > copy the compose file instead (“Copy”) and paste it in Container Manager,
   > create the three folders in File Station first.

5. Open **Container Manager** → “Project” → “Create”.
6. Project name: `gatecontrol-gateway`. Path: the folder `docker/gatecontrol-gateway`.
7. Choose “Use existing docker-compose.yml” → “Next” → “Done”. Container
   Manager now downloads the images (the NAS needs access to `ghcr.io` and
   Docker Hub for this) and starts three containers: `gateway`, `edge` and `mqtt`.

   > The message **“Your kernel does not support PIDs limit …”** is harmless.
   > The Synology kernel cannot set the process limit (`pids_limit`). Docker
   > leaves it out; everything else runs normally.

   > **If the project does not start and the message names `/dev/net/tun`**,
   > the Synology lacks the VPN device. A task in the Task Scheduler fixes
   > this (without SSH, user `root`, event “Boot-up”): it loads the module
   > `tun`, creates the device and then starts the gateway – also after every
   > restart of the NAS. The assistant shows the script to copy; steps and
   > explanation are in the [FAQ](07-faq.md#devnettun-is-missing-synology).

8. In a browser in the home network open `http://<address of the Synology>:8642`
   – the [setup page of the gateway](#the-setup-page-of-the-gateway).
9. Enter the **server address** and the **setup code** from the assistant
   (each with “Copy”) and click “Connect”. The page shows: code accepted →
   access data stored → VPN tunnel → GateControl reports the gateway as online.

10. The assistant continues to step 4 by itself.
11. **Automatic updates (once, recommended):** “Control Panel” → “Task
    Scheduler” → “Create” → “Scheduled Task” → “User-defined script”.
    - User: `root`
    - Schedule: daily, repeat every minute
    - Command: copy it from the assistant (unfold it at the bottom of step 3). It looks like this:

      ```bash
      PATH=/usr/local/bin:$PATH GATEWAY_STATE_DIR=/volume1/docker/gatecontrol-gateway/gateway-state GC_GW_COMPOSE_DIR=/volume1/docker/gatecontrol-gateway bash /volume1/docker/gatecontrol-gateway/update.sh
      ```

      If the folder `docker` is on another volume, replace `volume1`.

**Check:**

- Container Manager → “Container”: `gatecontrol-gateway-gateway-1`,
  `gatecontrol-gateway-edge-1` and `gatecontrol-gateway-mqtt-1` are running.
- The page of the gateway shows “Connected”, the assistant “NAS has reported”
  and “Tunnel is up”.

Nothing after 10 minutes? Is the project running? What does
`http://<address of the Synology>:8642` show? The log (Container Manager →
“Container” → `…-gateway-1` → “Log”) names the reason.

**The way before (with a file):** “Rather download the file gateway.env” in the
assistant. The package `gatecontrol-gateway-nas.zip` then also contains
`config/gateway.env` – delete the ZIP after extracting, it contains the access
key. You do not need the setup page then.

### Edge on the Synology

For [edge plugins](04-edge-and-smart-home.md) there is nothing more to do on
the Synology: the container `edge` runs without a network of its own, the
container `gateway` makes its connections and checks them. No kernel module
(formerly `xt_owner`) and no SSH are needed. If the compose file is from before
gateway 1.23.0, GateControl shows “Compose file outdated” – then download the
current file, see [chapter 4](04-edge-and-smart-home.md#compose-file-outdated).

## 3.3 Raspberry Pi

You need: a Raspberry Pi 5, 4, 3 B+ or Zero 2 W, a microSD card (at least
16 GB, class A1/A2), a PC with a card reader and the free
[Raspberry Pi Imager](https://www.raspberrypi.com/software/). No Docker or
Linux knowledge is needed.

There are two ways, depending on the model:

- **Pi with a LAN port** (Pi 5, 4, 3 B+): LAN cable only, no set-up file.
  You enter the server address and a setup code on the page of the Pi. The
  built-in WLAN of the Pi stays off.
- **Pi Zero 2 W (WLAN):** it has no LAN port. It connects via WLAN; the WLAN
  details go onto the card with the set-up file.

In the assistant you choose the model in step 2. Step 3 then shows exactly
the matching way. If you switch the model, everything you entered stays.

### Pi with a LAN port (Pi 5, 4, 3 B+)

1. Choose “Raspberry Pi” in the assistant and click “Next”.
2. **Step 2 – “Set up the Raspberry Pi”:**
   - “Model”: your Pi.
   - “Zigbee radio”: “Detect automatically” (for RaspBee II or ConBee) or “Off”.
   - “Advanced (optional)”: device name, time zone, SSH key. Without an SSH
     key, SSH stays off.
3. Click “Create gateway and continue”. GateControl stores your settings of
   step 2 for this gateway. The Pi gets them when it connects; no file is
   needed.
4. Download the “Pi image” (`.img.xz`).
5. Start the Raspberry Pi Imager:
   1. “Choose device” → the entry the assistant names. It follows your
      model: “Raspberry Pi 5”, “Raspberry Pi 4” or “Raspberry Pi 3”. The
      Pi 3 B+ is listed under “Raspberry Pi 3”.
   2. “Choose OS” → at the very bottom “Use custom” → the `.img.xz` file. Do not unpack it.
   3. “Choose storage” → your card.
   4. At “Apply OS customisation?” choose **No**.
   5. “Write” and wait (about 5–10 minutes).
6. Eject the card safely, put it into the Pi, connect the **LAN cable to the
   router**, power on. The first start takes 3–5 minutes.
7. In the browser of a device in the same home network, open the page of the
   Pi: `http://gatecontrol.local`. That is the Pi's name as long as it is not
   connected. If your router or computer does not resolve `.local` names,
   take the Pi's address from the device list of your router:
   `http://<address of the Pi>:8642`. If you gave the Pi a name of its own in
   the Imager, the page is `http://<name>.local`. The Pi shows “Connect to
   GateControl”.
8. In the assistant click “Pi is running – show the code”. Enter the
   **server address** and the **setup code** on the page of the Pi; both can
   be copied. The code works for 10 minutes and once, so it only appears at
   the press of the button. If it has expired, click “New code”.
9. After “Connect” the Pi fetches its access data and your settings. The
   assistant goes on to step 4 by itself.

More about the page: [The setup page of the gateway](#the-setup-page-of-the-gateway).

**Your settings on the code way:** without a device name of its own the Pi
calls itself `gc-<name of the gateway>`. An own name, the time zone, the SSH
key and “Zigbee: Off” reach the Pi when it connects. The device name works
with every Pi image. Time zone, SSH key and “Zigbee: Off” need a current Pi
image; an older one runs with `Europe/Berlin`, without SSH and with Zigbee
detection – then switch Zigbee off under “Radio”. A `settings.txt` on the
card wins.

**Check:** the assistant shows “Pi has reported in” and “Tunnel is up”.

### Pi Zero 2 W (WLAN)

1. Choose “Raspberry Pi” in the assistant and click “Next”.
2. **Step 2:** “Model” → “Pi Zero 2 W”. The WLAN fields appear below:
   - “WLAN name (SSID)” and “WLAN password”. The Zero 2 W only uses the
     2.4 GHz band, with WPA2 or the WPA2/WPA3 mixed mode. WPA3-only and WPA
     Enterprise do not work.
   - “WLAN country (radio rules)”, for example `DE`.
   - “Zigbee radio” and “Advanced” as above.
3. Click “Create gateway and continue”.
4. Download the “Pi image” and the “Set-up file (gatecontrol-setup.zip)”.
5. Write the image with the Raspberry Pi Imager as above. “Choose device” →
   “Raspberry Pi Zero 2 W”.
6. Unplug the card and plug it in again. A drive **`bootfs`** appears.
7. Unpack `gatecontrol-setup.zip` **directly** onto `bootfs`, not into a
   folder of its own. Then it looks like this:

   ```
   bootfs/
   └─ gatecontrol/
      ├─ gateway.env
      └─ settings.txt
   ```

8. Eject the card safely, put it into the Pi, power on.
9. Click “Pi is plugged in – next” in the assistant. The first start takes 3–5 minutes.

The Pi takes over `gateway.env`, the WLAN password and the SSH key at start-up
and then deletes them from the card. Do not leave the card lying around until
then. The WLAN password never goes to the server.

**With a USB LAN adapter** (for example with RTL8152/RTL8153 or AX88179) the
code way without a file works on the Zero 2 W as well: in step 3 click “use
server address and setup code”.

**File and code together:** downloading the set-up file does not invalidate a
code on screen. The other way round it does: when you connect the Pi by
code, it gets a new access key, and a set-up file downloaded before no longer
works. Do not put it on the card afterwards, or the Pi takes over the old key
at the next start. If the Pi was already connected, the assistant asks before
a new file.

### Troubleshooting

- **The page of the Pi does not open (Pi with a LAN port):** are the lights
  at the LAN port on? The Pi only connects by cable. Wait 3–5 minutes after
  power-on. Instead of `gatecontrol.local` use the address from the device
  list of your router (`http://<address of the Pi>:8642`).
- **The Zero 2 W does not report in or shows “Connect to GateControl”:** it
  did not find the set-up file. Often the ZIP was unpacked into a sub-folder,
  like `bootfs/gatecontrol-setup/gatecontrol/…`. Right is
  `bootfs/gatecontrol/gateway.env`. Move the folder `gatecontrol` directly
  into `bootfs` and restart the Pi. Or, with a USB LAN adapter, take the code
  way.
- **Nothing after 10 minutes:** put the card into the PC. The file
  `bootfs/gatecontrol/STATUS.txt` names the reason.
- **WLAN on a Pi with a LAN port:** new installations have the built-in WLAN
  off. A Pi that already runs on WLAN stays online after an update. “Device &
  software” then shows “WLAN operation is no longer supported – please switch
  to LAN”.

### settings.txt

The file `bootfs/gatecontrol/settings.txt` has one setting per line,
`NAME=VALUE`, **without quotes**. For the Pi Zero 2 W the assistant fills it for
you. A Pi with a LAN port does not need it, but you can still edit it by hand;
it wins. The most important entries:

| Entry | Meaning |
|---|---|
| `HOSTNAME` | Device name in the network |
| `ZIGBEE` | `auto`, `on` or `off` |
| `EDGE` | `on` (default) or `off` – edge container and MQTT broker |
| `TIMEZONE` | Time zone of the Pi, e.g. `Europe/Berlin` |
| `WIFI_SSID`, `WIFI_PSK`, `WIFI_COUNTRY`, `WIFI_HIDDEN` | WLAN – Pi Zero 2 W only |
| `SSH_AUTHORIZED_KEY` | public SSH key (user `gcadmin`) |
| `CACHE_DIR` | Folder for the [home cache](05-features.md#home-cache), best on a USB drive |

A wrong value is then named in `STATUS.txt`. All entries are explained in the
[Pi guide in the gateway repository](https://github.com/CallMeTechie/gatecontrol-gateway/blob/main/docs/deployment/raspberry-pi.md#settingstxt-wlan-zeitzone-ssh) (German).

**Updates:** The image has auto-update built in. You do not need to set up anything.

**Zigbee:** If the Pi detects a RaspBee II or ConBee, it starts deCONZ as well.
Then open Phoscon (`http://<IP-of-the-Pi>:8090`) and set a password **right away**.
Should Amazon Alexa find the devices: [Share with Amazon Alexa](05-features.md#share-with-amazon-alexa).

## 3.4 Linux machine with Docker

You need a Linux machine with Docker and Docker Compose in the same network as
your devices. The WireGuard kernel module has to be present (standard on
Debian 11+ and Ubuntu 22.04+).

### Steps

1. In the assistant choose “Other Linux machine” and click “Create gateway and continue”.
2. “Network mode”: **“Host (recommended)”**. Only then do L4 routes,
   Wake-on-LAN, edge plugins and the features of chapter 5 work.
3. Create a folder on the Linux machine and save the compose file from the
   assistant there as `docker-compose.yml` (“Copy” or “Download”). It contains
   no access data:

   ```bash
   sudo mkdir -p /opt/gatecontrol-gateway
   cd /opt/gatecontrol-gateway
   sudo nano docker-compose.yml      # paste the content from the assistant, save
   ```

4. Start the gateway:

   ```bash
   sudo docker compose up -d
   ```

   Docker creates the folders `config`, `gateway-state` and `gateway-cache` by itself.

5. In a browser in the home network open `http://<address of the machine>:8642`
   – the [setup page of the gateway](#the-setup-page-of-the-gateway) –, enter
   the **server address** and the **setup code** from the assistant and click
   “Connect”. The assistant then continues to step 4 by itself.
6. **Automatic updates (once, recommended):** download `update.sh` from the
   assistant (unfold it at the bottom of step 3) to `/opt/gatecontrol-gateway`,
   open `sudo crontab -e` and add the line from the assistant:

   ```
   * * * * * PATH=/usr/local/bin:$PATH GATEWAY_STATE_DIR=/opt/gatecontrol-gateway/gateway-state GC_GW_COMPOSE_DIR=/opt/gatecontrol-gateway bash /opt/gatecontrol-gateway/update.sh
   ```

**Check:**

- `sudo docker compose ps` shows `gateway`, `edge` and `mqtt` as running.
- The page of the gateway shows “Connected”, the assistant “Gateway has
  reported” and “Tunnel is up”.
- If not: `sudo docker compose logs gateway` names the reason.

In the network mode “Bridge” the compose file publishes the port 8642 of the
setup page (`ports: "8642:8642"`).

**The way before (with a file):** “Rather download the file gateway.env” in the
assistant, then download `docker-compose.yml`, `gateway.env` and `update.sh`,
put `gateway.env` into `/opt/gatecontrol-gateway/config/`
(`sudo chmod 600 config/gateway.env`) and run `sudo docker compose up -d`.

## 3.5 Proxmox

You need Proxmox VE 8 or newer and the host shell (web UI → node → “Shell”).

1. In the assistant choose “Proxmox” and click “Create gateway and continue”.
2. Copy the command shown and run it in the Proxmox shell. It creates an LXC
   container with the gateway and pairs it with a one-time code. The code is
   valid for 10 minutes; “New code” gives you a new one.
3. Wait 1–3 minutes.

This way installs the gateway **without Docker**. Edge plugins and the MQTT
broker need the edge container and therefore do not run there. If you need
them, use [3.4](#34-linux-machine-with-docker) in a VM.
GateControl says so at the gateway itself: the tabs “Edge plugins” and “MQTT”
and the row “Edge plugins & MQTT” show “No edge container on this gateway”.
This is a note – the switches stay usable.

**Check:** The assistant shows “Gateway has reported”.

## 3.6 Locations

A location says where a gateway is – for example “Home”, “Office” or
“Parents”. With several gateways in different places this keeps the overview.
A location has a name and, if you like, an address (street, postcode, town,
country). The peer group of a gateway is something else and stays as it is
(changed in the gateway under “More” → “Change name and group …”, see
[3.7](#37-managing-a-gateway)).

**Create and change locations:**

1. “Devices” → “Gateways” → “Locations” at the top.
2. “New location”: enter a name, the address is optional. “Create location”.
3. The pencil changes a location, the bin deletes it. If gateways are still
   there, GateControl asks first. The gateways stay as they are and show under
   “No location” afterwards.

**Set the location of a gateway:**

- when creating it in the assistant (step 1, see [3.1](#31-the-assistant-add-gateway)), or
- on the gateway: “More” → “Change location …”, in the overview in the card
  “Device & software” at “Location”, or with the location below the name.
  If the gateway is in a pool, “Also use it for …” sets the location for the
  pool partner at the same time.

**The list by location:** As soon as there is a location, the page “Gateways”
groups the gateways by location – one section per location with the address
and “x of y online”, “No location” last. “Group by: Locations | Pools”
switches to the view by pool; there each card shows its location. The browser
remembers your choice. Locations without a gateway only show in the dialog
“Locations”.

Only admins manage locations. They are part of the backup and come back with
a restore.

**Check:** Under “Gateways” your gateway is in the section of its location.

## 3.7 Managing a gateway

Gateways are managed on the page “Gateways” only – the page “Peers / Clients”
shows devices such as phones and laptops. Open “Devices” → “Gateways”, click
your gateway and then “More” at the top right. Under “Manage” you find:

- **Change name and group …** – name, description and peer group.
- **Renew access …** – makes the current access of the gateway invalid, for
  example when a `gateway.env` may have fallen into the wrong hands.
  GateControl always asks first: the running gateway loses its connection at
  once. Then GateControl shows the **server address** and a **setup code**.
  Open the page of the gateway in its home network
  (`http://<address of the gateway>:8642`) – after about two minutes it asks
  for a new code. Enter both there; the server address is fixed on the page,
  only the code can be entered. Routes and settings are kept. Older gateways
  without this page and gateways with a read-only folder `config` get a new
  file as before instead (the assistant at step 3, “Download gateway.env
  again”).
- **Renew keys …** – gives the gateway a new WireGuard key pair **and a
  PresharedKey**. A current gateway fetches the new keys by itself; you do not
  need to be in its home network, and the tunnel keeps running with the old
  key until the gateway has fetched them. It then restarts (about 30 seconds
  without routes). If it does not fetch them within 15 minutes, the old key
  stays valid – nothing is lost. Older gateways (or ones with a read-only
  folder `config`) are paired again with a setup code instead; the dialog then
  says that updating the gateway makes the automatic way possible.
- **Change proxy port …** – the port on which the gateway takes requests in the
  tunnel (default 8080; on a Synology e.g. 18080 when 8080 is taken).
- **Disable …** – cuts the tunnel. Routes through this gateway cannot be
  reached then. The gateway is listed at the bottom of the page under
  “Disabled gateways”; “Enable” switches it on again.
- **Remove gateway …** – shows which routes are switched off by it and asks for
  the tunnel IP of the gateway to be sure. The routes stay (disabled) and can be
  pointed at another gateway later.

**Check:** After “Change name and group …” the new name is on the card and in
the list of gateways.

### Gateway security: the badge “no PSK”

A PresharedKey (PSK) is an extra WireGuard key that the server and the gateway
share – it protects the tunnel against future quantum computers as well. New
gateways get one at setup. Gateways set up with an older GateControl version
often have none; since GateControl shows it, the head of their page carries the
badge **“no PSK”** and “Device & software” says “missing” at “PresharedKey”.
The tunnel works all the same; GateControl changes nothing about it by itself.

To add the PSK: click the badge “no PSK” (or “Add a PresharedKey …” next to
“missing”). That opens “Renew keys” (see above) right away. On a current
gateway you only confirm – it fetches the keys and the PSK by itself, without a
new setup. If the gateway is too old for that, update it first
([chapter 6](06-updating-a-gateway.md)) and click again. Afterwards the badge
is gone.

Does that apply to gateways in a pool too? Yes, every gateway has its own key;
renew them one after the other. While a gateway restarts, the reserve steps in
as with any short outage once it takes longer than the set threshold. For
devices such as phones and laptops the page “Peers / Clients” has the hint
“without PresharedKey”; devices with the GateControl app get their PSK
automatically when the server starts.

## 3.8 Versions and manual

Like a plugin, every gateway has its versions and its manual. Click “More” at
the top right of the gateway:

- **Versions** – every gateway version with its changes, the newest at the
  top. The version this gateway runs is marked **“Installed”**; every newer
  one **“Newer”**. If there is an update, a line above says how many versions
  it brings. First you see the newest ones (and everything down to the
  installed one); **“Show older”** adds ten more each time, “Hide older” folds
  them again. “What's new?” next to “Update to … available” in “Status” and
  the link “Gateway versions” in the hints “needs a newer gateway/image” lead
  here as well.
- **Manual** – chapters 3 to 7 of this guide right inside GateControl, with a
  table of contents. It ships with GateControl and needs no internet. The
  “Guide” links of the Gateways page and the instructions links of the
  assistant open it (in a new tab) right at the matching section.

GateControl loads the version list from GitHub (at most every 6 hours) and
keeps it. If your server cannot reach GitHub right now, you see the last
loaded list with a hint – or, if it was never loaded, a link to the versions
on GitHub.

**Check:** “More” → “Versions” shows “Installed” next to your gateway's
version.


## 3.9 Container gateways (CON10ER)

[CON10ER](https://github.com/CallMeTechie/CON10ER) manages containers on its
own hosts and can use GateControl as their public entrance. For this, CON10ER
starts a slim **container gateway** on every host and creates its routes
itself. In GateControl you only set up one access:

1. Open “Users”, pick your account, tab “Devices & access”, and click
   “Create API access” (needs the licence feature for API tokens).
2. Choose the right **“CON10ER integration”** and nothing else.
3. Enter the key shown (`gc_…`) in CON10ER. On the first contact the key binds
   itself to this one CON10ER installation; no other installation can use it
   after that.

CON10ER does the rest: create the gateway, pair it, sync the routes.

**How to spot them:**

- On the page “Gateways” they carry the badge **“CON10ER container”** with the
  connection (tunnel, direct or local). The home network tabs (DHCP, WLAN,
  radio, cameras, backup line …) and the update button are missing there:
  CON10ER decides the version.
- Their routes appear on the page “Routes” as cards of their own with the note
  **“managed in CON10ER”**. They belong to no domain zone.

**What you can change in GateControl:** the protection – route login, WAF, IP
and country filter, rate limit, bot blocker, mTLS and headers. Click
“Protection” on the card.

**What is locked:** domain, target, type, ports, on/off and “reachable from the
internet”. You change those in CON10ER; GateControl refuses a change with the
note “This field is managed in CON10ER”.

**Connections:**

| Connection | When | What GateControl does |
|---|---|---|
| Tunnel | home server without a fixed IP | WireGuard as with the home gateway |
| Direct | server with a fixed IP | connects with mTLS to one port of the host (default 8443); GateControl has its own gateway CA for it |
| Local | GateControl runs on the same host | talks to the gateway directly in the Docker network `con10er-gc` |

The domain of a CON10ER route must itself point to your GateControl server
(A/AAAA record) **or** carry a TXT record `_gatecontrol-challenge.<domain>`
with `gc-verify=<installation id>`. The main domain does not have to be added
in GateControl for this.

**Check:** on “Gateways” the gateway shows “CON10ER container”, and the routes
show “managed in CON10ER”.

Continue with [chapter 4: Edge plugins and Smart Home](04-edge-and-smart-home.md).
