# 9. Address assignment (DHCP) by GateControl

[← Backup line](08-backup-line.md) · [Contents](README.md)

A gateway can take over the **address assignment** of the home network from
the home router. This chapter explains what that is, when it is worth it, how
to switch over, what happens during an outage and how to go back at any time.

> **State of this version:** the address assignment runs on **exactly one**
> gateway per home network – without a standby. If that gateway is down longer
> than the lease time, devices lose their address. Two gateways sharing the
> leases (high availability) come in a later version. Read
> [“What happens during an outage?”](#what-happens-during-an-outage) first.

## What is DHCP? (in plain words)

Every device in the home network needs an **address** (e.g. `192.0.2.57`) so
other devices can find it. It also needs to know **where it goes to the
internet** (the “router”) and **whom it asks for names** (the “DNS server”).

A device gets all of this automatically when it connects – from a **DHCP
server**. So far that is almost always the home router. The address is only
“lent”: for a certain time, the **lease time**. Before it ends, the device asks
for a renewal (after half the time). If nobody answers, it keeps the address
until the lease ends – after that it has none.

Important: a home network may have only **one** DHCP server. Two would hand out
addresses at cross purposes.

## When is it worth it, when not?

**It is worth it if …**

- your home router does **not allow an own DNS server** (many Speedport models,
  cable routers) and you want the **DNS filter** for all devices – without
  entering it on each device. With GateControl as the DHCP server all devices
  get the filter automatically.
- you want to manage **fixed addresses** (reservations) conveniently from the
  network watch, with the names you gave there.
- you want to use the **house failover** later (selected devices over the
  backup line) – it builds on the address assignment by GateControl.

**It is not (yet) worth it if …**

- you have only **one gateway** and cannot run it reliably (no UPS, frequent
  tinkering, a Pi on a shaky SD card). Then the whole home network depends on
  that one device.
- your home router already handles DNS and fixed addresses the way you need.
- the gateway cannot get a **fixed** address.

## Requirements

1. **A gateway with the capability “DHCP”** (current gateway version). In the
   tab **“Notleitung & DHCP”**, “What this gateway can do” must show **works**
   for “DHCP server”.
2. **A fixed address for the gateway** – see the next section. This is the most
   important requirement.
3. **The service “dhcp”** next to the gateway (its own container with ISC Kea):
   - **Raspberry Pi (Pi image):** nothing to do, it is created when preparing.
   - **Synology / Linux with Docker:** use the current `docker-compose.yml` of
     the gateway (it has the service `dhcp` and the volume `dhcp-data` at the
     gateway, [chapter 6](06-updating-a-gateway.md)) and run
     `docker compose --profile dhcp up -d` once.
   - **Proxmox LXC (native installer):** not in this version yet. A **VM with
     Docker** works.
4. **Access to your home router's interface** – you switch its DHCP server off
   there (and back on in an emergency).
5. Recommended: the gateway on a **UPS**, so a short power cut does not stop it.

**Permissions:** the service `dhcp` needs only `NET_RAW` (Kea answers devices
without an address) and `NET_BIND_SERVICE` (ports 67 and 68). The gateway
container gets no new permissions.

### Fixed address for the gateway

**Why?** A gateway that hands out addresses must not get its **own** address by
DHCP. After a restart it would ask the home router – whose DHCP is off by then –
or itself, which is not running yet. It would be left without an address, and
the home network without DHCP.

**How does GateControl notice?** The self-test checks (read-only) whether the
operating system marks the address as “obtained by DHCP” and whether a DHCP
client runs on the computer (it then holds port 68). The result is shown under
“What this gateway can do” › **“Fixed address in the home network”** and in
step 1 of the assistant. Without a fixed address the role **cannot** be
switched on.

**Tip:** keep the address the gateway has today and make sure it lies **outside
the future DHCP range** (example: range `…100` to `…199`, gateway `…20`). Keep it
out of the home router's range as well.

#### Synology DSM

1. Open DSM: **Control Panel › Network › Network Interface**.
2. Choose the interface in the home network (e.g. “LAN 1”; with Open vSwitch
   “ovs_eth0”) › **Edit**.
3. Tab **IPv4**: **“Use manual configuration”**.
4. Enter IP address, subnet mask, gateway (= home router) and DNS server.
5. **OK.** The connection to DSM drops for a moment. If the NAS has several
   interfaces on “automatic”, switch all of them – otherwise a DHCP client keeps
   running.
6. In the portal: **“Check again”**.

#### Raspberry Pi (Pi image, NetworkManager)

```sh
nmcli -t -f NAME,DEVICE connection show
sudo nmcli connection modify "<name>" ipv4.method manual \
  ipv4.addresses <address>/<prefix> ipv4.gateway <home router> ipv4.dns <DNS>
sudo nmcli connection up "<name>"
```

The SSH connection drops; reconnect. If the Pi's **Wi-Fi** is connected by DHCP
too, set it to a fixed address as well or switch it off (`nmcli radio wifi off`)
– otherwise its DHCP client holds port 68.

#### Linux with Docker

First find out who manages the network:

| Manager | How the address becomes fixed |
|---|---|
| NetworkManager | as on the Pi: `ipv4.method manual …` |
| systemd-networkd | remove `DHCP=yes` from the `.network` file, add `Address=`, `Gateway=`, `DNS=`, `sudo networkctl reload` |
| Netplan (Ubuntu) | `dhcp4: false`, plus `addresses`, `routes` (via the home router), `nameservers`, `sudo netplan apply` |
| ifupdown (`/etc/network/interfaces`) | `iface <if> inet dhcp` → `inet static` with `address`, `netmask`, `gateway`, `sudo systemctl restart networking` |

#### Proxmox

- **VM with Docker:** inside the guest system as under “Linux with Docker”.
- **LXC:** Proxmox interface › container › **Network** › `net0` › **Edit** › IPv4
  **“Static”**, enter the address with prefix and the gateway, restart the
  container. (The DHCP role itself does not run natively in the LXC in this
  version yet.)

**Check:** “What this gateway can do” shows **works** for “Fixed address in the
home network”.

### And the backup router?

The backup router of the [backup line](08-backup-line.md) already has a **fixed
LAN address** and its **DHCP is off** (chapter 8.2). That stays. When
GateControl hands out the addresses this matters twice: a backup router that
does DHCP again after a reset would be a **foreign DHCP server** – GateControl
reports it at once.

## Step-by-step switch-over

In the gateway: tab **“Notleitung & DHCP”** › card **“DHCP”** › **“Set up …”**.
The assistant leads through seven steps. You can stop at any time; nothing
changes in the home network before step 5.

### 9.1 Check the fixed address

The assistant shows what is still missing: gateway version, self-test “DHCP
server”, **fixed address**, service “dhcp”, home network known, no other
gateway with the role. If the fixed address is missing, the guide for your
platform is right below. Then **“Check again”**.

### 9.2 Choose the range

**New** devices get an address from this range. Simplest is the same range the
home router used (“Use the suggestion” sets `…100` to `…199` in a usual home
network). Plus:

- **Exceptions:** single addresses or “from-to” that are never handed out
  (e.g. devices whose address is set on the device itself).
- **Lease times:** known devices (with a reservation) **3 days**, new devices
  **12 hours**. Long leases bridge an outage of the gateway.
- **DNS:** “Automatic” = the **DNS filter** of this gateway when it is on, else
  the home router. Never both – otherwise devices would bypass the filter via
  the home router. Alternatively “home router” or own DNS servers.

The gateway's own address, the home router and the DNS servers are never in the
range – GateControl takes them out and warns if the gateway's fixed address lies
inside it.

### 9.3 Compare the reservations

**“Take from the network watch”** suggests for every known device its **current
address** – with the name from the network watch, **guests** included. So TV,
printer, NAS and cameras keep their address, and **port forwardings in the home
router stay valid**.

- Devices with a **changing MAC** (phones with “private Wi-Fi address”) are not
  ticked: their MAC changes, a reservation does not help.
- Look at the **fixed assignments** and **port forwardings** in the home router:
  whatever was fixed there needs a reservation here. If a device is missing,
  add it by hand (MAC, address, name).
- **“Checked – save”** finishes the step.

### 9.4 Prepare the gateway's DHCP

**“Prepare the gateway's DHCP”** sends the settings to the gateway. It checks
them with Kea but does **not** start Kea yet. At the same time it looks for
other DHCP servers: the home router should now show up as a **“foreign DHCP
server”**. That is the counter-check: the protection works.

If it says “No other DHCP server visible” although the home router still does
DHCP, something is wrong (other network, firewall) – do not continue then.

### 9.5 Switch DHCP off in the home router

Now switch off the home router's DHCP server. Note or photograph first: range,
lease time, fixed assignments (for the fallback). **Leave IPv6 as it is.**

**General:** open the home router's interface › “Home network”, “LAN” or
“Network” › “DHCP server” › switch off › save.

**Example Speedport:** Home network › Home network (LAN) – depending on the model
“Name and address of the router” or “DHCP” › switch “DHCP server” off (on some
models in the expert settings) › save.

**Example FRITZ!Box:** Home Network › Network › Network Settings › IPv4 settings
(“additional settings” if needed) › untick “Enable DHCP server” › Apply.

Menu names differ by model and firmware. Then tick **“I switched DHCP off in the
home router”** in the assistant and click **“Done – the gateway takes over”**.

### 9.6 The gateway takes over

The gateway checks every 20 seconds whether another DHCP server still answers.
Kea starts only when **none** answers any more. Until then it says “Waiting:
the home router still hands out addresses”. If it stays there, DHCP is still on
in the home router (or another device hands out addresses).

### 9.7 Check

Devices fetch an address from the gateway when they reconnect or renew their
lease (at the latest after half the lease time). Faster: take a phone out of
the Wi-Fi and back in. The card shows the **active leases**; “since the start”
shows which devices the gateway already serves.

**Check:** the card shows **“DHCP running”**, and at least one device has an
address “since the start”.

## In operation

- **State:** Kea running, foreign DHCP server yes/no, active leases, range,
  router, DNS, lease times, reservations.
- **Settings and reservations** can be changed at any time. Kea reloads them
  without losing leases. Changes reach a device at its next renewal – or at
  once when you reconnect it.
- **Watch:** every 30 minutes the gateway checks whether another DHCP server
  answers. If one does, the notification **“Foreign DHCP server in the home
  network”** (critical) arrives. Kea keeps running.
- **Updates** of the gateway do not interrupt the address assignment: Kea runs
  in its own service `dhcp`. That one is not recreated by the automatic update;
  recreate it with `docker compose up -d dhcp` (short pause, leases stay).
- **Notifications** (Settings › Notifications, topic “network”): “Foreign DHCP
  server”, “DHCP in the home network without a server” and “DHCP back to normal”
  (critical), “DHCP gateway without a fixed address”, “DHCP settings refused”
  (high), “DHCP running / stopped” (info).

## What happens during an outage?

| What fails | What happens |
|---|---|
| **Internet** (landline) | Nothing for the address assignment – it keeps running in the home network. |
| **GateControl server** | Nothing – the gateway keeps handing out addresses. |
| **Gateway container** (update, restart) | Nothing – Kea keeps running in the service `dhcp`. |
| **Power cut, everything restarts** | The service `dhcp` starts Kea again with the stored settings – even without the server. Before that it checks that no other DHCP server answers. |
| **The whole gateway** (device off, broken) | Devices keep their address until their lease ends (known up to 3 days, new up to 12 h). **New** devices get no address. After the lease ends devices lose their address. GateControl reports “DHCP in the home network without a server” after 5 minutes. |
| **Kea crashes** | The gateway restarts Kea after 5 s, 30 s, 2 min, 10 min – each time only after checking for foreign DHCP servers. Notification “DHCP in the home network without a server”, then “back to normal”. |

**What to do if the gateway is down for longer?** Switch the DHCP server back on
in the home router ([fallback](#fallback-address-assignment-back-to-the-home-router)).
When the gateway comes back later, it does **not** start Kea while the home
router answers, and reports “Foreign DHCP server”. Then use “Back to the home
router” in GateControl – or switch the home router's DHCP off again.

## Fallback: address assignment back to the home router

In the card **“DHCP”**: **“Address assignment back to the home router”**.

1. Confirm: Kea on the gateway stops cleanly at once; the leases stay stored.
2. **Right after that** switch the DHCP server back on in the home router – best
   with the same range as before (Speedport: Home network › Home network (LAN) ›
   “DHCP server” on; FRITZ!Box: Home Network › Network › Network Settings › IPv4
   settings › “Enable DHCP server”).
3. Devices keep their address; at their next renewal they ask the home router.
   Faster: reconnect or restart important devices.

**Without the portal** (gateway off, no internet): only step 2. Nothing else is
needed.

## Reservations and guests

- A **reservation** is a fixed address for a device, recognised by its **MAC**.
  Reserved devices get the long lease time (default 3 days).
- Reservations may lie inside or outside the range; not allowed are the address
  of the gateway and of the home router, duplicate addresses or MACs.
- **Guests** from the network watch (“Guest (visit)”) are suggested the same way
  and marked “Guest” in the list. They are ordinary reservations – without an
  owner, as in the network watch.
- Devices with a **changing MAC** do not get a reliable reservation. If a phone
  always needs the same address, switch off the “private address” in its Wi-Fi
  settings for your home network.
- The names from the network watch appear in the lease list.

## IPv6

GateControl hands out **IPv4** only. The home router keeps handing out IPv6
itself (router advertisement). Devices with IPv6 can therefore reach the
internet past the gateway and get DNS servers over IPv6 from the home router.
For the DNS filter this means: it works fully on IPv4; whoever wants to filter
IPv6 too checks in the home router which DNS it announces over IPv6. Own IPv6
by the gateway is not planned.

## Troubleshooting

| Symptom | Cause | Solution |
|---|---|---|
| Step 1: “No fixed address: the gateway gets its address by DHCP” | The gateway's network is set to “automatic” | Give it a fixed address ([guide](#fixed-address-for-the-gateway)), “Check again” |
| Step 1: “a DHCP client runs on the computer (port 68)” | An interface (often Wi-Fi or a second network card) still gets its address by DHCP | Set all interfaces to fixed addresses or switch the extra one off |
| “Service ‘dhcp’ missing” | Old compose file without the service `dhcp` | Renew the compose file, `docker compose --profile dhcp up -d` |
| “The gateway lacks the volume ‘dhcp-data’” | Gateway service without the volume `dhcp-data` | Renew the compose file, `docker compose up -d` |
| Self-test “DHCP server” “does not work: port 67 taken” | Another DHCP service on the host (DSM package “DHCP Server”, dnsmasq, Pi-hole) | Switch that service off |
| Step 4: “No other DHCP server visible” although the home router does DHCP | Gateway in another network, firewall blocks ports 67/68 | Check network and firewall, otherwise do not continue |
| Step 6 stays at “Waiting: the home router still hands out addresses” | DHCP still on in the home router, or another device (backup router, repeater) hands out addresses | Switch DHCP off there |
| “Kea does not start: another DHCP server answers” (critical) | After a restart/crash a foreign server answers | Find the foreign server (the card names its address) and switch it off – or “Back to the home router” |
| “Kea refuses the settings” | Invalid combination (rare) | Details in the card, correct the settings |
| “The home network or the gateway's address changed” | New fixed address or another network | Back to the home router and set it up again |
| A device gets no address | Range full, device still on an old lease, Wi-Fi problem | Enlarge the range, reconnect the device; look at the lease list |
| A device has a different address than before | No reservation | Add a reservation, reconnect the device |
| A port forwarding in the home router stopped working | The device has a new address | Add a reservation with the old address |

## FAQ

### Do I really have to change the home router?

Yes. Two DHCP servers in the same network do not get along. That is why the
gateway starts its DHCP server only once the home router is silent.

### Can the home router step in as a standby when the gateway fails?

No. A home router whose DHCP is off does not switch it back on by itself. The
fallback is done by hand (one switch in the home router). With two gateways
(later version) the second one steps in.

### Do I need the backup line for this?

No. The address assignment works without the backup line. Both complement each
other, though.

### Does anything change about my port forwardings?

Not if the devices keep their address – that is what the reservations of step 3
are for. The port forwardings themselves stay in the home router.

### Which software hands out the addresses?

ISC Kea DHCPv4 – in the gateway's image, in its own service `dhcp`.

### What does GateControl see of my devices?

The lease list (address, MAC, name, expiry) – for admins in the portal only.
Notifications name no addresses.

### Where are the technical details?

In [feature-home-dhcp.md](../feature-home-dhcp.md) (contract gateway ↔ server,
Kea configuration, protections; German). The manual check is in the
[test protocol](../testprotokoll-notleitung.md), part 3 (German).
