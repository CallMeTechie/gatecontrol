# 8. Backup line (backup internet over LTE/5G)

[← FAQ and troubleshooting](07-faq.md) · [Contents](README.md)

## What is it? Who is it for?

When the internet at home fails, a gateway normally loses its connection to the
GateControl server. Then no alarms get through: no Wi-Fi guard, no camera
notice, no timely "gateway offline".

The **backup line** changes that. A second router with a SIM card (LTE or 5G)
sits in the home network as the **backup router**. If the landline fails, the
gateway sends its connection to the server through this router. Tunnel,
heartbeat and alarms keep running. When the landline is back, the gateway
switches back by itself.

Good to know:

- It is **only about the gateways' way to the server**. TVs, phones and other
  devices in the house keep using the home router. They still have no internet
  during an outage. (A "house failover" for chosen devices is a later step.)
- Any LTE or 5G router with a LAN port fits. GateControl needs no particular
  brand and no access to the router's web interface.
- The feature is **off by default**. You switch it on per gateway.
- It works with one gateway just as with several. Every gateway has its own
  backup line through the same backup router.

**Who is it for?** Everyone who relies on notices from the house: home alarm
with the Wi-Fi guard, cameras, radio smoke detectors, holiday homes, houses that
are often empty. If you use GateControl for remote access only, you usually do
not need it.

## Requirements

- A gateway with version **1.54.0** or newer. In the tab **"Backup line & DHCP"**,
  "What this gateway can do" tells whether it works on your platform (the
  gateway's self-test, see [What my gateway can do](#what-my-gateway-can-do-self-test)).
- An **LTE or 5G router** with at least one LAN port whose web interface lets you
  set:
  - a **fixed LAN address** of the router,
  - **DHCP server off**,
  - **Wi-Fi off** (recommended).
- A **SIM card with data**. A cheap data SIM is enough (see
  [Data usage and costs](#data-usage-and-costs)).
- A **free port on the switch** (or the home router) and a network cable.
- Recommended: a **UPS** for switch, backup router and gateway (see
  [Limits](#limits)).

The gateway needs **no new permissions**. It uses the same as for the tunnel
(`NET_ADMIN`). Nothing changes in the compose file.

## Sketch

```text
                       GateControl server (on the internet)
                          ▲                      ▲
            normal way    │                      │  backup line (outage only)
                          │                      │
                 ┌────────┴───────┐     ┌────────┴────────┐
                 │   landline     │     │ mobile LTE/5G    │
                 └────────┬───────┘     └────────┬────────┘
                          │                      │
                 ┌────────┴───────┐     ┌────────┴────────┐
                 │  home router   │     │  backup router   │
                 │  (as before)   │     │  DHCP off,       │
                 │                │     │  Wi-Fi off,      │
                 │                │     │  fixed address   │
                 └────────┬───────┘     └────────┬────────┘
                          │   cable              │   cable
        ══════════════════╧══════════════════════╧════════════  home network switch
                │                     │                    │
         ┌──────┴──────┐       ┌──────┴──────┐      ┌──────┴──────┐
         │  gateway 1  │       │  gateway 2  │      │ all other    │
         │ 2nd address │       │ 2nd address │      │  devices     │
         │ in the      │       │ (optional)  │      │ (unchanged)  │
         │ backup net  │       │             │      │              │
         └─────────────┘       └─────────────┘      └─────────────┘
```

The backup router sits with an **address range of its own** in the same wired
network as the home router. Every gateway gets a **second address** in this
range, on the network interface it already has. Other devices notice nothing,
because the backup router does no DHCP.

## Step-by-step set-up

### 8.1 Choose an address range for the backup router

The backup router gets an **address range of its own** that does not occur in
your home network yet. Example: your home network uses `192.168.X.0/24` (X is
the number of your home network). Then take another range for the backup
router, such as `192.168.Y.0/24` with another number Y, or a range from `10.…`.

This chapter uses **`192.0.2.1`** for the backup router. It is an example
address from the documentation range. Use your own everywhere.

### 8.2 Prepare the backup router (not connected to the home network yet)

Do this **before** the router joins the home network. Otherwise it may hand out
its own addresses to your devices.

1. Insert the SIM card, switch the router on.
2. Connect a laptop **with a cable directly** to the router's LAN port (not to
   the home network). Open the router's web interface (address and password are
   usually on the label).
3. **Change the admin password.** The interface will be visible in the home
   network later.
4. **Check mobile data:** the router has internet ("Status" or "Mobile"). Enter
   the SIM PIN and APN if needed.
5. **Set a fixed LAN address**, e.g. `192.0.2.1`, netmask `255.255.255.0`
   (prefix 24). Save. Afterwards the interface is only reachable at this address
   (give the laptop an address from the range, e.g. `192.0.2.10`, or reconnect).
6. **Switch the DHCP server off.** This is the most important step.
7. **Switch Wi-Fi off** (2.4 GHz and 5 GHz). Nobody needs the backup router's
   Wi-Fi, and a jammer could disturb it anyway.
8. Optional: switch off cloud services, automatic firmware updates over mobile
   data and the vendor's remote maintenance. That saves data.
9. Restart the router and check that DHCP stayed off.

**Examples for common devices** (menu names may differ):

| Device type | Fixed address | DHCP off | Wi-Fi off |
|---|---|---|---|
| Router with an OpenWrt interface (LuCI) | "Network" → "Interfaces" → "LAN" → "Edit" → IPv4 address | same dialog, tab "DHCP Server" → "Ignore interface" | "Network" → "Wireless" → "Disable" |
| Typical LTE router with its own interface | "Network" / "LAN settings" → "LAN IP address" | "LAN settings" → "DHCP server" → off | "Wi-Fi" / "Wireless" → off |
| 5G router controlled by an app | in the app under "Network" / "LAN" (often only in the web interface) | "DHCP" → off (option missing: see below) | "Wi-Fi" → off |
| Combined router (DSL/cable with an LTE slot) | not needed – such devices switch over themselves | – | – |

**DHCP cannot be switched off?** Then do **not** connect this router to the
switch – it would give your devices wrong addresses. In this version the backup
line only uses the connection at the home network switch (the network interface
the gateway already has). A connection at a second network port or a USB
adapter of the gateway is planned for a later step. Until then, choose a router
whose DHCP can be switched off.

**Do not connect it over Wi-Fi.** If the backup router joins the home network
over Wi-Fi, a deauth attack or a jammer disturbs the backup line as well.

### 8.3 Connect the backup router to the home network

1. Network cable from the backup router's LAN port to the home network
   **switch** (or to a free LAN port of the home router).
2. Quick check: a phone in the home Wi-Fi still gets an address from your home
   network (not from the backup router's range).

**Check:** the home router does not list the new device as a DHCP client, and
your other devices have internet as usual.

### 8.4 Switch the backup line on in GateControl

1. "Gateways" → your gateway → tab **"Backup line & DHCP"**.
2. Under **"What this gateway can do"**, "Backup line for its own tunnel" must
   be ticked. If a reason is shown, read [Troubleshooting](#troubleshooting).
3. Card **"Settings"**:
   - **Address of the backup router:** the fixed address from step 8.2, e.g.
     `192.0.2.1`.
   - **Network prefix:** usually `24`.
   - **Own address of this gateway:** leave it empty. GateControl picks a free
     address in the backup router's range (counted from the top, e.g. the
     second to last). With several gateways each gets its own.
   - **Test interval:** 30 minutes (default).
   - **Data limit:** 500 MB per month (default). `0` means no limit.
4. **"Save"**.
5. Switch **"Use the backup line"** on.
6. **"Test now"**. After about 10 to 20 seconds "Last test" shows e.g.
   "14:30 · ok · 410 ms" and the green badge **"Backup line ready"** appears.

Repeat step 8.4 for every further gateway. The addresses appear in these
settings only – never in notices, lists or the log.

**Check:** in the gateway list the card carries the badge "Backup line ready".

### 8.5 Notifications

The backup line's notices are in the notification center under the topic
**"Network"** (admins only):

| Row | Notices | Default |
|---|---|---|
| "Internet down – backup line active / back to normal" | "Internet down – backup line active", then silently "Internet back to normal" | high, all-clear silent |
| "Backup line failed, landline unstable, data volume" | "Backup line failed" (2 tests in a row), "Landline unstable", "80 % of the data volume", "Data limit reached" | normal |

Recipients, priority and e-mail are set under "Notifications" → "Rules".

## What happens during an outage?

| Time | What happens |
|---|---|
| t = 0 | The landline fails (provider fault, cable cut, home router off). |
| 0 – 30 s | Every gateway checks every 10 s whether it reaches the server through the home router. After the **third failure** it asks through the backup router (cross-check). |
| ≈ 35 s | Cross-check passed: the gateway **switches over**. Only the way to the server (server address and tunnel endpoint) now goes through the backup router. The tunnel is back within 25 s at most. No "gateway offline", no pool change. |
| ≈ 40 s | Notice **"Internet down – backup line active"** with the cause ("home router does not answer" or "router reachable, provider down") and the volume. If several gateways switch, the same notice is updated. |
| during the outage | Heartbeat, alarms and control keep running. Speed test, home cache and print jobs pause. The data counter runs. |
| way back | The gateway keeps checking the landline every 10 s. It switches back only after **3 minutes without interruption**. |
| afterwards | Silent notice **"Internet back to normal"**: "The backup line was active for 46 min and used 112 MB." (example values) |

**If the server itself is gone** (not reachable through the backup router
either), the gateway does not switch. The event log shows "Server gone on both
ways".

**If the landline flickers**, the gateway switches at most **4 times per hour**.
If switching back would be the fifth switch, it stays on the backup line and
reports **"Landline unstable"**. It switches back as soon as switches are free
again.

**Home alarm:** if the landline fails together with the **home router** (router
does not answer) and the Wi-Fi guard raises an alarm "medium" within
**± 2 minutes**, it becomes **"high"**: "Alarm: internet down and Wi-Fi
disturbed". This notice rings through "Do not disturb". A fault at the provider
only (router answers) does not raise it.

## Data usage and costs

The values are estimates. The tab "Backup line & DHCP" shows the real figures
("Volume (month)", "Today").

| Item | Standby (landline works) | Backup mode (per day) |
|---|---|---|
| Test run per gateway (every 30 min, ≈ 8 KB) | ≈ 0.4 MB per day | – |
| The backup router's own traffic (time, update check) | 0.1 – 1 MB per day | 0.1 – 1 MB |
| Tunnel + heartbeat + reports per gateway | – | ≈ 11 MB |
| Alarms, control, portal | – | 1 – 8 MB |
| **Example: 1 gateway** | **≈ 0.5 – 1.5 MB per day** | **≈ 12 – 20 MB** |
| **Example: 3 gateways** | **≈ 1.5 – 2.5 MB per day** | **≈ 35 – 45 MB** |

If you use services in the home network through GateControl during an outage
(photos, cameras in the browser, files), that traffic comes on top.

**Data limit:** 500 MB per month per gateway by default. At 80 % a notice
comes. At 100 % the tunnel over the backup line pauses. **Heartbeat and alarms
keep running** – they are small. The limit starts again at the beginning of the
month. Raising it takes effect at once.

**Costs:** a data SIM with 1 to 3 GB per month is enough for most households.
Watch out for:

- no minimum spend or expiry with little use (some prepaid cards are blocked
  after months without top-up),
- whether the tariff charges by volume or throttles,
- abroad: switch roaming off.

## Limits

- **Jammer:** a jammer can disturb mobile radio as well. Then the backup line
  does not help. The server then only notices that the gateway is gone
  ("gateway offline").
- **Power cut without a UPS:** without power neither switch nor backup router
  nor gateway runs. Put all three on a UPS. The backup router usually needs only
  a few watts.
- **No video over LTE:** camera recordings, home cache, speed tests and print
  jobs do not run over the backup line. Live pictures through a route do work,
  but cost a lot of data.
- **Gateways only:** other devices in the house still have no internet during
  an outage (later step "house failover").
- **IPv4 only:** the backup line covers IPv4. A server reachable over IPv6 only
  cannot be reached through it.
- **Cable, not Wi-Fi:** the backup router must be cabled to the home network.
- **If the server moves:** the gateway remembers the server's addresses (the
  home router's name service often fails with the line). If the server's address
  changes, it learns the new one during the next landline operation.

## Platforms

Whether it works is shown by the gateway's **self-test** in the tab "Backup
line & DHCP". The table says what to expect.

| Platform | Backup line | Notes |
|---|---|---|
| **Raspberry Pi (Pi image)** | yes | Full control over the image. Fine on a Pi 3B+ as well. |
| **Linux with Docker** (Debian, Ubuntu, VM in bridge mode) | yes | Host network as for the tunnel. A VM in NAT mode is not supported today either. |
| **Synology DSM 7.2** | likely | The second address is proven. Policy routing on DSM is unchecked – the self-test decides. The DSM firewall must not block traffic from the backup router's range. With Open vSwitch the address sits on `ovs_eth0`. |
| **Proxmox LXC** (native installer) | likely | The Proxmox firewall (IP filter on the container's network device) can block the second address. Then switch "IP filter" off for the container network or allow the address. |
| **Proxmox VM / other hypervisors** | as Linux | Bridge mode only. |
| QNAP, Unraid | no promise | Only the self-test decides. |
| Docker Desktop (Windows, macOS) | no | No real host network. |

For Synology and Proxmox there is a [test protocol](../testprotokoll-notleitung.md)
(German) to check beforehand whether your platform can do it.

## What my gateway can do (self-test)

The backup line is the first building block. Later GateControl can take over
more in the home network: **handing out addresses (DHCP)** and, for selected
devices, a **router address** that forwards over the backup router during a
landline outage ("house failover"). Whether that works on your gateway depends
on the platform: a Raspberry Pi, a NAS, Proxmox or another Linux machine come
with different kernels, permissions and firewalls.

That is why **every gateway checks for itself** what works on it and reports it
to the server. You see the result before you switch anything on. Nothing is
switched on by the check: in this version there is only the display.

### Where do I see it?

- "Gateways" → your gateway → tab **"Backup line & DHCP"** → card **"What this
  gateway can do"**. Every building block is listed with its result, the reason
  and what to do, followed by "Who hands out addresses today?", when it was last
  checked and the button **"Check again"**.
- Further down in the same tab: **"All gateways: what they can do"**. The table
  shows all gateways grouped by home network. It is the basis for assigning the
  roles later (who does DHCP, who holds the router address, who is standby).
- The card **"DHCP"** in the same tab: there a gateway takes over the address
  assignment of the home network – with an assistant ([chapter 9](09-address-assignment-dhcp.md)).
  The row **"Fixed address in the home network"** in "What this gateway can do"
  is the most important requirement for it. House failover and DHCP high
  availability come later.

### When does the gateway check?

- **At every start**, so also after every update (about 15 seconds after the
  start, once the network is up).
- On request with **"Check again"**. The gateway gets the order with its next
  configuration (right away) and checks everything again, the backup line
  included. That usually takes less than 10 seconds. Useful after you changed
  something, e.g. the compose file or a service on the NAS.

The button needs gateway version **1.55.0** or newer. Older gateways show
"update needed".

### What is checked?

| Building block | What the gateway checks | What for later |
|---|---|---|
| **Backup line for its own tunnel** | policy routing with its own table, the home network interface, the tunnel, the data counter (the test of step 1) | backup line |
| **Forwarding with NAT** | whether forwarding (`ip_forward`) is on or could be switched on, policy routing with its own table, MASQUERADE with the gateway's iptables (otherwise nftables), whether the host firewall blocks forwarding | house failover: get devices online over the backup router |
| **Floating router address (VRRP)** | keepalived present, the `NET_RAW` capability (VRRP and "gratuitous ARP"), setting and removing an additional address, multicast for VRRP | a router address that moves to the other gateway when one fails |
| **DHCP server in the home network** | port 67 free and openable, broadcasts, the `NET_RAW` capability; whether the DHCP server (Kea) is already there | handing out addresses in the home network |
| **Who hands out addresses today?** | one careful request to the DHCP server in the home network (see below) | basis for the later switch-over |

### What does the self-test change? Nothing permanently.

- **Test rules and test addresses** are removed at once. They use addresses
  from ranges reserved for documentation that never occur in a home network,
  and a separate test table GateControl does not use otherwise.
- The test chain for NAT is **not jumped to from any chain** and deleted right
  away. If the NAT table is missing, the self-test does **not** create it (it
  would stay loaded until the next reboot) but uses a separate nftables test
  table and deletes it afterwards.
- **Forwarding (`ip_forward`) is only read**, never set.
- The additional address only applies to the gateway itself (`scope host`) and
  is gone after a split second. **No VRRP packet** and no ARP is sent.
- Port 67 is opened only briefly. The gateway **does not answer** requests from
  devices and hands out no address.
- Every check has a time limit. If it runs out or the gateway is shutting down,
  it takes back everything the check had set. Even after a crash, the next
  start removes any leftovers.
- **The compose file, the Pi image and the Proxmox installer stay unchanged.**
  If a building block needs more permissions, the self-test says exactly that
  instead of changing it behind your back.

### What do the results mean?

| Display | Meaning |
|---|---|
| ✓ **works** | The building block is possible on this gateway. Below it says with what (e.g. "MASQUERADE with iptables (legacy)"). |
| – **does not work** | The building block is not possible here. Below are the **reason** and **what to do**. |
| ? **cannot be checked** | The self-test could not find out without changing something permanently or sending data that could disturb. Reason and what to do are shown below. |
| · **no result yet** | The gateway has not reported anything yet (just started, offline or too old). |

Grey rows such as **"DHCP high availability … comes with a later version"**
are building blocks that come with DHCP. With only one gateway the floating
router address also says "needs a second gateway in the home network": an
address that moves to the other gateway needs another gateway.

### Who hands out addresses today?

If GateControl is to take over DHCP later, it has to be clear who does it
today, usually the home router. The gateway asks **once, carefully**: it sends
a **DHCP information request (DHCPINFORM)**. With it, a device that already has
its address only asks for settings. A DHCP server answers it **but hands out no
address** and creates nothing. Windows Server detects foreign DHCP servers the
same way.

| Display | Meaning |
|---|---|
| **home router** | The home router (default gateway) hands out the addresses. The normal case. |
| **please check** – "another device (maker)" | Not the home router but e.g. a NAS, a Pi-hole or a second router hands out the addresses. The maker comes from the MAC address. |
| **several** | More than one DHCP server answers. That leads to wrong addresses, e.g. when the backup router does DHCP again after a factory reset. Fix it quickly (see 8.2). |
| **unknown** – "No answer" | Nobody answered. Some routers do not answer this request. That does not mean there is no DHCP server. |
| "Cannot be checked: port 68 belongs to the DHCP client …" | The machine gets its own address by DHCP. Then the self-test leaves the port alone. The home router's interface also shows who hands out addresses. |

The DHCP servers' addresses are not sent to the server. Only whether it is the
home router, and the maker, are reported.

### Typical reasons per platform

#### Raspberry Pi (Pi image)

The Pi image brings everything: permissions, keepalived, iptables, nftables.
Usually all building blocks show "works".

- **DHCP: "Port 67 is taken"** – a DHCP service runs on the Pi (e.g. Pi-hole
  with DHCP or dnsmasq). Switch it off only when GateControl is to take over
  DHCP later.
- **Pi 3B+:** everything works, but the network sits on the USB 2 bus. As a
  standby or in a household with one gateway and few devices that is fine.

#### Synology DSM

- **DHCP: "Port 67 is taken"** – the NAS runs the **"DHCP Server"** package or
  the DHCP server of a network interface ("Control Panel" → "Network" →
  "Network Interface" → "Edit"). No rush: switch it off only when GateControl
  takes over DHCP later.
- **Forwarding: "Policy routing is not available"** – older DSM kernels have no
  policy routing. Update DSM. If it still does not work, another gateway (e.g. a
  Pi) takes this role.
- **Forwarding: "The NAT table is missing" / "MASQUERADE is missing"** – DSM
  (kernel 4.4) only knows legacy iptables, which is exactly what the gateway
  image brings. With Container Manager running, the NAT modules are usually
  loaded.
- **Forwarding: "ip_forward is off on the host"** – with Container Manager it is
  usually on. Otherwise create a task "at boot-up" as root in DSM's "Task
  Scheduler": `sysctl -w net.ipv4.ip_forward=1`.
- **Floating router address:** with Open vSwitch it sits on `ovs_eth0`; the
  gateway finds that itself. The DSM firewall must not block VRRP (protocol 112)
  between the gateways. That can only be checked with a real switch-over and is
  part of the [test protocol](../testprotokoll-notleitung.md) (German).
- **Permissions:** if `NET_RAW` or `NET_BIND_SERVICE` is missing, the compose
  file comes from an old template. Recreate the project in Container Manager
  with the current compose file ([chapter 6](06-updating-a-gateway.md#63-synology-renewing-the-compose-file)).

#### Proxmox LXC (native installer)

The gateway runs in the container as root without Docker.

- **Floating router address: "keepalived is not installed"** – the installer
  does not bring it. Run `apt install keepalived` in the container. The service
  stays off; GateControl starts it only with a later version.
- **Hint "Proxmox: IP filter or MAC filter"** – if "IP filter" is on in the
  firewall of the container's network device, it blocks the floating address.
  That cannot be checked without a real switch-over. For the later function,
  switch "IP filter" off or allow the address there.
- **Forwarding: "NAT table missing", "MASQUERADE missing" or "not loaded yet"**
  – an LXC container cannot load kernel modules. Run
  `modprobe iptable_nat nft_masq` on the **Proxmox host**, add them permanently
  to `/etc/modules`, then "Check again".
- **Forwarding: hint "Forwarding is still off"** – in LXC the gateway may set
  `ip_forward` itself later. Nothing to do.

#### Proxmox VM, Linux with Docker (Debian, Ubuntu, …)

- **DHCP: "Port 67 is taken"** – a DHCP service already runs on the machine
  (e.g. `dnsmasq`, `isc-dhcp-server`, Pi-hole, a container with DHCP). Stop it
  or plan another gateway for DHCP.
- **Forwarding: hint "FORWARD: DROP"** – Docker blocks forwarded packets by
  default. The later version adds its own rules for it. Nothing to do.
- **Hint "Virtual machine: spoofing protection"** – hypervisors (Proxmox
  firewall, VMware, Hyper-V) can block VRRP and foreign MAC/IP addresses. For
  the later function allow "MAC address spoofing" or "promiscuous mode" there.
- **A VM in NAT mode** is not supported today either. The gateway needs a bridge
  into the home network.

#### Others (QNAP, Unraid, Docker Desktop)

There is no promise for QNAP and Unraid; only the self-test decides. Docker
Desktop (Windows, macOS) has no real host network and is not suited for
gateways.

### Permissions in the compose file

The current template already contains every permission the later building
blocks need. **No new permissions are added.**

```yaml
    network_mode: host
    cap_drop:
      - ALL
    cap_add:
      - NET_ADMIN         # tunnel, addresses, rules
      - NET_BIND_SERVICE  # ports below 1024 (DHCP: 67)
      - NET_RAW           # VRRP, gratuitous ARP, DHCP
      - SETGID
      - SETUID
```

If the self-test reports "NET_RAW is missing" or "NET_BIND_SERVICE is
missing", the compose file is older. Take the current one from the assistant or
from [chapter 6](06-updating-a-gateway.md) and recreate the container. The
self-test never changes the compose file itself.

### Switching single checks off

To keep a check from running, switch it off with a variable in `gateway.env`
(or under `environment:` in the compose file):

```sh
GC_SELFTEST_SKIP=dhcpServers        # only the request "who hands out addresses?"
GC_SELFTEST_SKIP=vip,dhcp           # several, separated by commas
GC_SELFTEST_SKIP=all                # all new checks
```

Possible names: `routing`, `vip`, `dhcp`, `dhcpServers`. The check of the
backup line itself cannot be switched off. Switched-off checks show as "cannot
be checked – switched off".

### Troubleshooting the self-test

| Symptom | Cause | Solution |
|---|---|---|
| All new building blocks "no result yet", "update needed" | gateway older than 1.55.0 | Update the gateway ([chapter 6](06-updating-a-gateway.md)). |
| "The gateway has not reported a result yet" | gateway just started or offline | Wait 30 seconds. If it is offline, fix the connection first. |
| "Check requested" stays | the gateway has not fetched its configuration yet | Is the gateway online? See the tab "Overview". It fetches it within a minute at the latest. |
| "Check again" is greyed out | a check is running or the gateway is too old | Wait a moment or update. |
| "cannot be checked – took too long" | a command hung (e.g. a heavily loaded firewall) | "Check again". If it stays, look at the log (below). |
| DHCP "does not work: port 67 is taken" although you know of no DHCP service | NAS package, Pi-hole, dnsmasq of another container in the host network | On the machine, `ss -lunp \| grep ':67 '` shows who holds the port. |
| "Who hands out addresses today?" shows **several** | a second DHCP server in the home network | Switch off the unwanted one (often: the backup router after a factory reset, see 8.2). |
| Result does not fit the platform | result from the last start | "Check again". |

**Gateway log:** every run writes a line `platform check: done` with the
result per building block:

```sh
docker compose logs gateway 2>&1 | grep "platform check"   # Docker (in the compose file's folder)
journalctl -u gatecontrol-gateway | grep "platform check"  # Proxmox LXC (native)
```

On Synology: Container Manager → "Container" → gateway container → "Log" →
search for `platform check`.

The technical details (every probe, telemetry fields) are in
[feature-platform-check.md](../feature-platform-check.md). To check by hand on
Synology and Proxmox: [test protocol](../testprotokoll-notleitung.md) (German),
steps 9 to 13.

## Testing: how to check that it works

**Quick test without an outage:** tab "Backup line & DHCP" → **"Test now"**. Expected:
"Last test … · ok · … ms", badge "Backup line ready", a row "Test · ok" in the
event log.

**Real test (takes about 6 minutes):**

1. Have your phone ready, notifications on.
2. At the **home router, pull the cable to the internet** (DSL, fibre or cable
   connection). Not the switch, not the gateway. Alternatively switch the home
   router off – then the cause is "home router does not answer".
3. After **about 40 seconds**: notice "Internet down – backup line active". In
   the gateway list the gateway carries **"via LTE"**, above it "Internet down ·
   landline down since … · backup line active since …".
4. In the portal (from the phone on mobile data) the gateway is **online**.
5. Plug the cable back in (or switch the router on and let it boot).
6. After **a little more than 3 minutes** of stable landline: silent notice
   "Internet back to normal" with duration and volume. The badge turns green
   again.

The **event log** then shows "Switched to the backup line" and "Back on the
landline".

## Troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| "What this gateway can do": "needs gateway version …" | gateway too old | Update the gateway ([chapter 6](06-updating-a-gateway.md)). |
| "not possible: no permission (NET_ADMIN missing)" | container without `NET_ADMIN` | Use the compose file from the assistant (the tunnel needs the permission anyway). |
| "not possible: policy routing not available" | kernel without `ip rule` (some NAS) | Go through the platform [test protocol](../testprotokoll-notleitung.md) and report the result. Way out: a gateway on a Pi or a Linux machine. |
| "not possible: no home network interface found" | gateway not in the host network | Run the container with `network_mode: host`. |
| Test: "backup router does not answer" | wrong address, cable missing, router off, other address range | Check the address in the settings, cable and power, repeat the laptop test from 8.2. |
| Test: "server not reachable over the backup line" | SIM without data, no signal, wrong APN, volume used up | Backup router's interface: mobile status, volume, APN. |
| Other devices suddenly get strange addresses | the backup router's DHCP is on (e.g. after a factory reset) | Disconnect the backup router from the switch, switch DHCP off (8.2). |
| "Landline unstable" | the landline drops again and again | Check provider or home router. The gateway stays on the backup line meanwhile. |
| "Data limit reached" | much traffic over the backup line | Raise the limit or wait (new month). Alarms still get through. |
| "Gateway offline" during an outage anyway | backup line off, test failed, backup router without power, jammer | Check badge and event log, check the UPS. |
| Badge stays "Backup line: not tested yet" | the first test is still due | Press "Test now". |

## FAQ

### Do I need a backup router for every gateway?

No. One backup router serves all gateways in the same home network. Every
gateway gets its own address in its range.

### Can't the home router do this itself?

Some routers can use an LTE backup themselves (e.g. with a USB stick or a
built-in modem). Then GateControl's backup line is not needed – the whole house
gets backup internet. Many routers cannot, or only with the provider's
accessories.

### My backup router cannot switch DHCP off. What now?

Then it does not suit this version: at the switch it would hand out addresses
to your devices. A connection at a second network port or a USB network adapter
of the gateway (without the switch) comes in a later step. Until then, choose a
router whose DHCP can be switched off – most can.

### Can I use a phone as a hotspot?

Not as a permanent solution: a phone joins over Wi-Fi or USB, neither fits the
backup line (cable at the switch). Add battery, updates and a hotspot that
switches itself off. A cheap LTE router is more reliable.

### Does the backup line run all the time and cost money?

No. In normal operation only the test run is active (≈ 8 KB per test). Only
during an outage does the way to the server go through the backup router.

### Do other devices in the home network see the backup router?

Its web interface is reachable in the home network if you know its address.
That is why you change the admin password. It hands out no addresses (DHCP
off).

### What happens when I switch the backup line off?

The gateway removes everything it set for it: second address, rules, counters.
The home network is as before.

### Where are the technical details?

In [feature-uplink-failover.md](../feature-uplink-failover.md) (contract
gateway ↔ server, events, state machine, routing rules; German).

Next: [chapter 9: address assignment (DHCP) by GateControl](09-address-assignment-dhcp.md).
