# 10. House failover

[← Address assignment (DHCP)](09-address-assignment-dhcp.md) · [Contents](README.md)

With the **house failover**, selected devices – cameras, doorbell or the smart
home hub, for example – stay online even when the landline fails. This chapter
explains how it works, what you need, how to set it up, what happens during an
outage and how to switch it off again.

> **State of this version:** one floating router address per home network – and
> optionally a second one for the
> [load balancing with two gateways](#load-balancing-with-two-gateways). Both
> are optional and off by default.

## What is it? (in plain words)

Every device in the home network has a **router** set: its gate to the
internet. Normally that is the home router. When the landline fails, that gate
is closed – even if an LTE/5G router stands in the house as a backup.

With the [backup line](08-backup-line.md) the **gateways** already keep their
connection to the server over the backup router. The house failover passes this
on to **selected devices**:

1. The selected devices do not get the home router as their router over DHCP,
   but a **floating router address** of the gateways (for example
   `192.0.2.10`).
2. The gateway holding that address passes the devices' traffic **to the home
   router in normal operation**. Nothing changes for the devices – port
   forwardings in the home router keep working.
3. **When the landline fails**, the gateway's backup line switches. After that
   it sends the selected devices to the internet over the backup router too.
4. **When the gateway itself fails**, another gateway takes the address over
   within seconds ("floating"). The devices do not notice.

All other devices (TV, computers, phones) stay with the home router and are
offline during a landline outage – as before. That keeps the SIM card's data
volume for what matters.

Technically: the gateways hold the address with VRRP (keepalived), forward only
the traffic of the selected devices and translate it with NAT over the backup
router during an outage. Details:
[feature-house-failover.md](../feature-house-failover.md).

## Requirements

| What | Why | Where |
|---|---|---|
| **Backup line** on every gateway that should hold the address | without it there is no way over LTE | tab "Backup line & DHCP", [chapter 8](08-backup-line.md) |
| **Address assignment (DHCP) by GateControl** running | only then do the devices get the router address | card "DHCP", [chapter 9](09-address-assignment-dhcp.md) |
| **fixed address** of every gateway taking part | the partners find each other by their LAN addresses | as in chapter 9 |
| **fixed addresses of the devices** | forwarding works per device | created as a reservation on saving if there is none |
| self-test "**Forwarding with NAT**" and "**Floating router address**" green | otherwise the platform cannot do it | card "What this gateway can do" |
| **DNS filter** on for at least one of the gateways | it answers the devices' DNS questions – also during an outage – and gives them IPv4 only | tab "Features" |
| gateway version with house failover | capability `house-failover` | update, [chapter 6](06-updating-a-gateway.md) |

**No new permissions** for the gateways and no new ports to the outside. The
compose file already has everything (`NET_ADMIN`, `NET_RAW`, `SETUID`,
`SETGID`).

**One gateway or several?** It works with one. But then: if that one gateway
fails, the selected devices have no internet although the home router runs.
With a **second gateway** the other one takes the address over in about 3–4
seconds.

**Between the gateways** VRRP must get through (IP protocol 112, unicast from
gateway to gateway). A firewall on the gateway machine (for example the DSM
firewall or the Proxmox firewall) must allow it – see the
[test protocol](../testprotokoll-notleitung.md), step 12.

## Which devices are suited?

**Well suited** – little data, but important during an outage:

- cameras reporting alarms or motion clips (without constant uploading to a
  cloud)
- doorbell with app
- smart home hub, alarm system, smoke detector base
- heating control, wallbox control
- an emergency tablet or emergency phone

**Not suited** – lots of traffic, the volume is gone quickly:

- TVs, streaming sticks, game consoles
- computers with large downloads or backups
- cameras with **constant cloud upload**

The device list comes from the **network watch**. GateControl suggests suitable
devices ("suited") and warns about video devices ("not recommended").
**Guests** are hidden and cannot be chosen – only "Show guests" and "Allow
guests" change that.

## Set-up step by step

Open one of the gateways, tab **"Backup line & DHCP"**, card **"House
failover"** → **"Set up …"**. The settings apply to the whole home network –
whichever gateway you open them from.

### 10.1 Choose the router address

The floating router address must

- be in the home network (same network as the home router),
- be **outside the DHCP range** (otherwise DHCP could give it to a device),
- be **free** – no device, no reservation, no lease, no gateway, not the home
  router.

GateControl suggests a free address high in the network ("Use the
suggestion"). An example: home network `192.0.2.0/24`, DHCP range `.100` to
`.199` → router address `192.0.2.10` or `192.0.2.254`. If you enter an address
in use, the card tells you why it does not work right away.

### 10.2 Gateways and roles

- **Main gateway** (priority 150): holds the address when all start at the same
  time. Choose the strongest gateway with real gigabit (a NAS, for example).
- **Reserve** (priority 100, further ones 50 and 25): takes over when the main
  gateway fails.

Only gateways that passed the self-test "Forwarding with NAT" and "Floating
router address", have a fixed address and have their backup line switched on
can be chosen. The others are greyed out with the reason (for example "backup
line off").

> A gateway with weak hardware (a Pi with a USB 2 network, say) is fine as a
> reserve.

### 10.3 Choose the devices

Tick the devices that should go over LTE during an outage. Every chosen device
keeps its address: if it has no DHCP reservation yet, it gets one with its
current address.

### 10.4 Data volume of the devices

Under "Data volume of the devices over LTE":

| Setting | Default | Meaning |
|---|---|---|
| Monthly limit | 2048 MB | after it, the devices are blocked over LTE |
| Daily limit | 300 MB | the same per day |
| Throttle per device | 2048 kbit/s | per direction, over LTE only |

More under [Data usage](#data-usage).

### 10.5 Save and switch on

"Save" checks everything. The section **"Before switching on"** ticks what is
ready: DHCP by GateControl, gateways, router address, devices, DNS filter. When
all are green, **"Switch on"** works.

Then:

1. The gateways set up the router address (within about 10–30 seconds). The
   card shows which gateway holds it.
2. The selected devices get the router address at their **next lease
   renewal** – at the latest after half the lease time (with a 3-day lease for
   known devices that is about 36 hours). **Faster:** disconnect the device
   from the Wi-Fi briefly or restart it.

### 10.6 Check

- On a chosen device: router (gateway) = the router address, DNS = the
  gateway's address.
- Card "House failover": "Held by" shows a gateway, "Way of the devices" shows
  "landline (home router)".
- To be really sure: practise an outage – as in [chapter 8](08-backup-line.md),
  pull the cable between the home router and the line. After about 35–40
  seconds the card shows "over LTE" and the device stays reachable.

## What happens during an outage?

### The landline fails

| Time | What happens |
|---|---|
| t = 0 | landline down (provider fault, cable, home router off) |
| 0 – 30 s | every gateway checks the server over the home router every 10 s, then the cross-check over the backup line |
| ≈ 35 s | the gateways' backup line is active: tunnel, heartbeat and alarms go over LTE |
| ≈ 35–40 s | the gateway with the router address sends the selected devices over the backup router (at most 5 s after its backup line) |
| ≈ 40 s | notice **"House failover active over LTE"** (topic network), next to "Internet down – backup line active" as before |

Open connections of the devices break once at the switch and reconnect (the
gateway "forgets" them on purpose so nothing hangs). Devices not selected stay
offline.

### The landline comes back

When the landline is **stable for 3 minutes**, the backup line switches back.
A few seconds later the selected devices go over the home router again. A
silent notice **"House failover back to normal"** with the duration follows.

### A gateway fails

| Time | What happens |
|---|---|
| t = 0 | the gateway with the router address is gone (power, update, crash) |
| ≈ 3–4 s | another gateway takes the address over and announces itself in the home network |
| ≈ 5 s | the devices go over the new gateway – during an outage over LTE too |
| shortly after | notice **"Router address moved to …"** |

During an **update** the gateway hands the address over properly first – the
switch then takes only about a second.

When the old gateway returns, it does **not** take the address back. That is on
purpose: no back and forth. The main gateway only holds the address again after
the other one fails once or both restart. (With the
[load balancing](#load-balancing-with-two-gateways) switched on this is
different: there a returning gateway takes its address back after one minute.)

### All gateways fail

Then the selected devices have **no internet**, even if the home router runs.
The card shows "No gateway with the router address reachable". Remedy: start a
gateway again – or [go back to the home router](#fallback-switch-the-house-failover-off).

## Data usage

The house failover has its **own pot "devices"**, separate from the gateways'
pot (backup line, chapter 8):

| Pot | Default | What happens when it is full |
|---|---|---|
| gateways (backup line) | 500 MB per month | the tunnel pauses; **heartbeat and alarms keep running** |
| devices (house failover) | 2 GB per month, 300 MB per day | **only the selected devices** are blocked over LTE |

- Only what the devices use **over LTE** counts – nothing in normal operation.
- At **80 %** a notice comes, at **100 %** a second one and the devices are
  blocked. A new day or month or a higher limit lifts the block.
- The **throttle** (default 2 Mbit/s per device and direction) keeps a single
  device from using up the volume in minutes.
- The card shows the usage today and this month, the device list the usage per
  device today.

**Rough figures** (no guarantee): doorbell and smart home hub a few MB a day; a
camera with motion clips 10–50 MB a day; a camera with constant cloud upload
several hundred MB to GB a day – the house failover is not meant for that.

## IPv6

The home router hands IPv6 to **all** devices (by "router advertisement"). A
device with IPv6 would then go straight over the home router for many targets –
bypassing the gateway. During an outage it would be offline after all.

That is why the **DNS filter** gives the selected devices **IPv4 only** (no
AAAA and HTTPS answers). They then connect over IPv4 and the router address.
The device list says "IPv4 only".

Limits:

- devices with **fixed IPv6 targets** get around it.
- devices with **their own DoH** (encrypted DNS right in the device) do not ask
  the DNS filter and get around it as well.
- GateControl deliberately hands out **no IPv6 of its own** – that would hit
  every device.

If you do not need IPv6 in the home network, you can switch it off in the home
router. Then this problem does not exist at all.

## Fallback: switch the house failover off

Card "House failover" → **"Switch the house failover off"**. This works at any
time and goes like this:

1. **From now on** DHCP names the home router again as router for the selected
   devices, and as DNS what all other devices get.
2. The devices take it at their **next lease renewal** – at the latest after
   half the lease time. Faster: reconnect or restart the device.
3. **Until then the gateways keep holding the router address** – no device
   loses the internet. The card shows "Fallback running: 2 of 5 devices took
   the home router".
4. Once all devices switched (or the lease time of known devices is over),
   GateControl switches the house failover off completely: the gateways remove
   router address, rules and keepalived.

**"Switch off completely now"** (while the fallback runs) removes the router
address at once. Devices still using it have no internet until their next lease
renewal.

If the **address assignment** itself goes back to the home router
([chapter 9](09-address-assignment-dhcp.md)), the devices get the home router
anyway – switch the house failover off first.

## Troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| "Switch on" stays grey | an item under "Before switching on" is missing | fix the red item; the line names the reason |
| gateway greyed out in the choice: "backup line off" | without a backup line no way over LTE | switch this gateway's backup line on (chapter 8) |
| greyed out: "self-test: no floating router address" | keepalived, `NET_RAW` or the platform are missing | the card "What this gateway can do" shows reason and fix; update the compose file |
| "The address is in use" | a device, reservation or lease already uses it | "Use the suggestion" or another address outside the DHCP range |
| device still has the home router as router | lease not renewed yet | wait (half the lease time) or reconnect the device |
| device has the router address but no internet | no gateway holds the address (card: "nobody") | check the gateways; keepalived errors are in the gateway's row |
| **"Two gateways hold the router address"** | VRRP does not get through between the gateways | firewall on the gateway machines: allow protocol 112 between the gateways; on Proxmox check the IP/MAC filters (test protocol step 12) |
| switch on gateway failure is slow or does not happen | hypervisor blocks the second MAC/address, switch with port security | on VMs allow "MAC spoofing" or "promiscuous mode"; check port security on the switch |
| landline outage: device offline although the card shows "over LTE" | device uses IPv6 directly or its own DoH | "IPv4 only" works through the DNS filter only – switch IPv6 off in the home router or DoH off in the device |
| landline outage: card still shows "landline" | the backup line of the gateway holding the address is not active | chapter 8, troubleshooting of the backup line; the gateway's row shows "backup line not set up" |
| notice "devices' data volume used up" | pot "devices" full | raise the limit or wait; deselect devices with lots of volume |
| note "without throttling" | kernel module `xt_hashlimit` missing | keeps running without the throttle; choose the limits carefully |
| note "without conntrack" | program `conntrack` missing (old native installer) | `apt install conntrack` in the container/LXC; otherwise long UDP connections only break after minutes at the switch |
| gateway row "error: forward_off" | forwarding off on the host and cannot be switched on | set `net.ipv4.ip_forward=1` on the host (with Docker it is usually on already) |

## FAQ

### Do I have to hand DHCP to GateControl for this?

Yes. Only then do the selected devices get a different router address than the
others. Many home routers cannot do that per device. See
[chapter 9](09-address-assignment-dhcp.md).

### Does anything change for devices I do not select?

No. They keep the home router and the DNS as before.

### Are the selected devices slower in normal operation?

Hardly. The gateway passes their packets to the home router (without
translation; the answers come straight from the home router). For a few devices
with little traffic this is not noticeable. The house failover is not meant for
TVs and large downloads.

### Do my port forwardings in the home router keep working?

Yes, unchanged in normal operation. During an outage over LTE there are no port
forwardings from outside – that is down to the mobile network (usually without
a public address of its own). For access from outside there are GateControl's
routes through the tunnel.

### What if the gateway with the address is being updated?

It hands the address over first; another gateway takes over in about a second.
With only one gateway the devices are offline for the duration of the update.

### Why does the main gateway not take the address back after a restart?

So the address does not jump back and forth needlessly (every switch breaks
open connections). The card shows which gateway holds it right now.

### Can I have two router addresses so the gateways share the load?

Yes, with the [load balancing with two gateways](#load-balancing-with-two-gateways)
(below). It is optional and off by default.

### Is the VRRP connection between the gateways protected?

The gateways only talk to the partners they know (unicast) and drop packets
from others. A password per home network protects against mix-ups. VRRP does
not protect against someone in the home network forging packets on purpose –
such a person could just as well contest the home router's address.

### Raising the home alarm?

Stays as described in [chapter 8](08-backup-line.md): if the landline fails
together with the home router and the Wi-Fi guard reports something within
± 2 minutes, the home alarm becomes "high". The house failover does not change
that.

### Where is the technology described?

In [feature-house-failover.md](../feature-house-failover.md) (contract gateway ↔
server, roles, notices). The manual check is in the
[test protocol](../testprotokoll-notleitung.md), part 5.

## Load balancing with two gateways

If you have two (or more) suitable gateways, you can spread the selected
devices over **two floating router addresses**: **address A** and **address
B**. Normally the main gateway holds address A and the first reserve address B.
So **both** gateways forward devices every day. If one fails, the other holds
both addresses. The load balancing is **optional and off by default** – without
it the house failover works as described above with one address.

```text
                 Address A (e.g. 192.0.2.10)     Address B (e.g. 192.0.2.11)
main gateway     holds A (priority 150)          reserve for B (100)
first reserve    reserve for A (100)             holds B (priority 150)
further ones     reserve for both (50, 25)       reserve for both (50, 25)

camera, alarm system      → router = address A
doorbell, smart home hub  → router = address B
```

### What it brings – and what not

**It brings:**

- **Both ways are in use all the time.** Each of the two gateways forwards
  devices every day – during an outage both over LTE. A fault (a firewall rule,
  a forgotten update, a problem with the second address) shows up in everyday
  use and not only during an outage.
- **The work is shared.** Forwarding and address translation (NAT) are split
  over two gateways. That relieves weaker hardware, such as a Pi with a USB-2
  network port.
- **A failure first hits only half.** If a gateway fails, only the devices on
  its address have a gap of 3–4 seconds; the others notice nothing.

**It does not bring:**

- **No faster internet.** Every device still goes through **one** gateway and
  **one** line – normally the home router, during an outage the backup router.
  Lines are not bundled and the bandwidth does not double.
- **No automatic distribution by load.** You decide which device uses which
  address (with a proposal from GateControl). Nothing moves by itself – that
  would be hard to follow and would cut running connections during an outage.
- **No replacement for the fallback.** If **all** gateways fail, the selected
  devices have no internet – as without load balancing.

With few devices and little traffic (doorbell, sensors) the shared load rarely
matters. The real benefit is that both ways stay tested.

### Requirements

| What | Why |
|---|---|
| **The house failover is on** (see above) | the load balancing extends it |
| **two gateways** that passed the self-test "Forwarding with NAT" and "Floating router address" **and are online** | otherwise the card does not even offer the switch |
| both take part in the house failover: **main gateway** and **first reserve** | they normally hold address A and B |
| a gateway version with load balancing (capability `house-lb`) on both | older gateways do not know address B |
| a **second free address** in the home network, outside the DHCP range | address B |
| the backup line on both | as for the house failover, so both forward over LTE during an outage |

"Online" means: the server got a heartbeat within the last minutes (the limit
"gateway counts as failed", 90 s by default). A gateway that is just coming back
from a pool's waiting time already counts.

**No new privileges** and no new ports. VRRP (IP protocol 112) must pass between
the gateways – that is already needed for the house failover.

### Set-up

Card **"House failover"** → section **"Load balancing (two router
addresses)"**. The section appears while the house failover is on.

1. **Choose address B.** The same rules as for address A apply: in the home
   network, outside the DHCP range, free (no device, no reservation, no lease,
   no gateway, not the home router) – and **not** address A. "Use the suggestion"
   fills in a free address. Example: address A `192.0.2.10`, address B
   `192.0.2.11`. → **"Save address B"**.
2. **Check the list.** Three ticks must be green: house failover on, two
   gateways ready, address B free. A red point names the reason.
3. Switch on **"Load balancing (two router addresses)"** and confirm.
4. GateControl distributes the devices **alternately** (A, B, A, B, …) if you
   have not saved a distribution of your own yet. The table "Distribution of the
   devices" shows the router address of every device and through which gateway
   it normally goes.

The gateways then set up address B (within about 10–30 seconds). The card shows
"Holds address A" and "Holds address B", the badge at the top right shows
**"distributed"**.

**When does it apply?** The devices on address B get it at their **next lease
renewal** – at the latest after half the lease time (about 36 hours for known
devices with 3 days). Faster: briefly disconnect the device from the Wi-Fi or
restart it. Until then they keep using address A – that is not an error, they
have internet all the time.

### Change the distribution

In the table **"Distribution of the devices"** choose "Address A" or "Address B"
per device. Changed rows are marked "not saved" until you press **"Save
distribution"**. Your choice stays even when the card refreshes in between.

- **"Use the proposal (alternating)"** distributes all devices anew: A, B, A,
  B, … in the order of the list. With an even number of devices both addresses
  are equally full.
- **New devices** (ticked under "Change settings") automatically go to the
  address with fewer devices. Existing devices stay where they are.
- The line below the table counts the devices per address.
- A change applies, as above, at the **next lease renewal**. Until then the
  gateways hold both addresses – no device loses the internet.

**Tips for the distribution:**

- Split devices with more traffic (a camera with motion clips) over both
  addresses, not all onto one.
- If one gateway has weaker hardware (a Pi with USB-2 network), give it the
  devices with little traffic. Which gateway normally holds which address is
  shown above the table: "Normally: address A at …, address B at …".
- To relieve a gateway later, move single devices by hand. GateControl never
  moves anything by itself.

### Behaviour during an outage

**A gateway fails** (power, update, crash):

| Time | What happens |
|---|---|
| t = 0 | e.g. the first reserve (holds address B) is gone |
| ≈ 3–4 s | The main gateway takes over address B and now holds **both** addresses |
| ≈ 5 s | The devices on B go through the main gateway – during an outage over LTE |
| shortly after | Notice **"Address B taken over by …"** (topic network); the card shows "one gateway holds both" |

The devices on address A notice nothing. During an **update** the gateway hands
its address over properly first – the switch then takes about one second.

**The gateway comes back:**

| Time | What happens |
|---|---|
| t = 0 | The gateway runs again and reports |
| 60 s | It takes **its** address back (the one with its higher priority) |
| shortly after | Notice **"Address B back at …"**; the card shows "distributed" again |

The waiting time of one minute prevents back and forth when a gateway is
unstable (for example restarts several times). When the address is taken back,
the devices on it have a short gap; over LTE their running connections are set
up anew once.

**The landline fails:** Both gateways switch their backup line and forward their
devices over the backup router – each with its own address translation (NAT).
As usual **one** notice "House failover active over LTE" comes. "House failover
back to normal" only comes once **both** gateways go through the home router
again.

**Both gateways fail:** No gateway holds an address – the selected devices have
no internet, even if the home router runs. A further gateway (reserve with
priority 50/25) takes over both addresses if there is one. Otherwise the
[fallback](#fallback-switch-the-house-failover-off) helps.

**Data volume:** The pot "devices" (limit per month and per day) is **shared by
both addresses**. Each gateway counts what it forwards over LTE; the server adds
both up. At 80 % of the sum a notice comes, at 100 % a second one – then
**both** gateways block the selected devices over LTE (with the note "The pot is
shared by both router addresses"). Gateways and alarms keep running. A new day
or month or a higher limit lifts the block. The throttle still applies per
device.

### Fallback: switch the load balancing off

Switch **"Load balancing (two router addresses)"** off. The dialog explains the
steps:

1. **From now on** DHCP gives **every** selected device **address A** again.
2. The devices on address B take this over at their **next lease renewal** – at
   the latest after half the lease time. Faster: reconnect the device.
3. **Until then the gateways keep address B.** No device loses the internet. The
   card shows "Fallback of the load balancing running: 1 of 2 devices on address
   B took over address A".
4. Once every device on B has switched (or the lease time of known devices is
   over), the gateways remove address B by themselves. Address A stays where it
   is the whole time – the house failover continues without a gap, as with one
   address.

**"Remove address B now"** (while the fallback runs) removes it at once. Devices
that still use B are then without internet until their next lease renewal.

If you switch off the **whole house failover**, the load balancing ends with it;
the next time it is switched on, the load balancing is off again.

### Troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| The section shows "Not available: it needs two gateways …" | fewer than two gateways with a passed self-test, the new version and a heartbeat | check the card "What this gateway can do" on both; update a gateway; start an offline one |
| Switch grey, point "The main gateway and the first reserve need a gateway update" | one of the two does not know address B | update ([chapter 6](06-updating-a-gateway.md)) |
| Point "Choose a main gateway and at least one reserve" | only one gateway takes part in the house failover | tick a reserve under "Change settings" |
| "Address B must differ from address A" / "taken" / "in the DHCP range" | address B does not fit | "Use the suggestion" or another free address outside the range |
| A device still has address A as router after the change | lease not renewed yet | wait (half the lease time) or reconnect the device |
| Badge "one gateway holds both" stays | the other gateway is gone or not ready | the gateway's row in the table: "offline", "disturbed"? start the gateway; after the start it takes a minute |
| Badge "nobody holds address B" | no reachable gateway has B, e.g. both partners gone or a keepalived fault | check the gateways' state; the devices on B have no internet meanwhile |
| **"Two gateways hold address B"** | VRRP does not get through between the gateways | as for the house failover: allow protocol 112 between the gateways, check Proxmox/hypervisor filters |
| An address keeps moving back and forth | a gateway restarts all the time or briefly loses the network | fix the cause at the gateway (power, cable, memory); if need be switch the load balancing off, then there is only address A without taking back |
| After a switch during an outage: devices on one address briefly offline | running connections are set up anew on purpose | normal; back after a few seconds |
| Notice "Data volume of the devices used up" although each gateway shows little | the pot is for the sum of both | raise the limit or deselect devices with much traffic |
| The gateway row names an error for B (`bad_vip_b` and similar) | the gateway dropped address B, A keeps running | save address B again; server and gateway up to date? |

### FAQ on the load balancing

#### Will my internet get faster?

No. Every device goes through one gateway and one line. The load balancing only
spreads the forwarding over two gateways and keeps both ways in practice.

#### Why does GateControl not distribute by load automatically?

A change of the router address only applies at the next lease renewal – after
hours. By then the load has long changed again. Besides, every switch during an
outage cuts the running connections. With few selected devices it hardly helps.
A fixed, understandable distribution is better here.

#### Do I need a third gateway for it?

No. Two are enough. A third one is reserve for **both** addresses and takes
over when both others fail.

#### Why does a gateway take "its" address back – but not with one address?

With one address there is nothing to distribute; every switch would only be an
unnecessary gap. With two addresses the distribution should return after an
outage, otherwise one gateway would hold both for good. The minute of waiting
catches an unstable gateway.

#### What happens to the data volume when both gateways forward over LTE?

Both count, the server adds up. The limits apply to the sum – so the load
balancing cannot double the pot.

#### Does it work with the DHCP failover (two DHCP gateways)?

Yes. All DHCP gateways get the same reservations with address A or B per
device. Which gateway does DHCP and which holds which router address are
independent of each other.

#### Can I change address B later?

Yes, also while the load balancing runs ("Save address B"). The gateways take
over the new address, address A stays where it is. The devices on B get the new
address at their next lease renewal – until then they have no router over the
old one. Better: switch the load balancing off first, wait until the fallback is
done, then set the new address B and switch it on again.

#### Where is the technology described?

In [feature-house-failover.md](../feature-house-failover.md), section 10 (the
contract gateway ↔ server). The manual check is in the
[test protocol](../testprotokoll-notleitung.md), part 6.

Next: [chapter 11: Remote maintenance over SSH](11-remote-maintenance-ssh.md) – a terminal on the gateway, right in the portal.
