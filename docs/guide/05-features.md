# 5. Home gateway features

[← Edge plugins and Smart Home](04-edge-and-smart-home.md) · [Contents](README.md) · [Next: Updating an existing gateway →](06-updating-a-gateway.md)

A gateway can do more than the tunnel. You find all features like this:

1. “Devices” → “Gateways” → click your gateway.
2. Tab “Features” (the number next to it says how many are on).

There you switch each feature on or off, grouped by area (“Eyes on the home
network”, “Devices at home”, “For the whole home network”, “Internet & power”,
“Extensions”, “System”). At the top it shows roughly how much memory the gateway needs with
the features that are on. The gateway's overview only shows in the card
“Features” what is on and what is off; “Manage” leads to the tab. Tabs of a
feature that is off look faded with “· off” and still open.

The list of gateways already shows what is on: at the bottom of every card
the features that are switched on appear as small chips (“Print & scan”,
“Cameras”, “Radio” …). If there are more than three, a “+3” follows – a click
on it opens the tab “Features” of that gateway.

Gateway pools (several gateways in the same network that step in for each
other) are under “Gateways” as well: as a group of their own in the list, with
“Create pool” at the top right and “Open pool” for the settings. There is no
separate page “Gateway Pools” in the menu any more.

In a pool the reserve keeps checking whether it reaches the targets in the
home network – for the routes of the pool and also for routes pinned to one
gateway of the pool (they move along on an outage). The pool page shows the
result on each of these routes: “… reaches the target” or “… does not reach
the target”. That way you see before an outage whether the reserve could take
the route over.

The same check applies to **every** gateway in the pool, the one working right
now included. If one of them does not reach a target, it says “does not reach
all targets” – on the reserve “reserve does not reach all targets”, on the
active gateway “working now, does not reach all targets”. Under “Reach
checked” the pool page names which gateway misses which target. **Not
counted** are routes you switched off (listed with “switched off”) and routes
set to “Only when needed” (the target is off on purpose, e.g. a PC with
Wake-on-LAN). Such targets never cause “does not reach all targets” or
“partly protected”.

For that the reserve also gets the TCP routes of its partner and opens
their listen ports. If that fails (for instance because the port is already
taken on its device), it shows “degraded” and names route, port and reason in
“Status” – see the [FAQ](07-faq.md#gateway-degraded).

### Create a host: make a device at home reachable under a domain

For a server, a NAS or another device in the home network to be reachable under
a name like `nas.example.com`, you create a host with at least one forwarding
(route). The home network needs a gateway for that.

1. “Services” → “Domains / Routes”. If the domain is still missing: “Add
   domain”. Its DNS (A record) must point to the GateControl server.
2. “New host” → “Address”: enter the name (subdomain) and choose the domain. The
   target, that is the gateway, comes from the domain.
3. “Device in the LAN”: enter the LAN address of the device or “Search the LAN”.
   The router should always give the device the same address.
4. “Forwardings”: choose the type and the “Target port”. For a web interface that
   is HTTPS with the port it uses in the home network. “Backend HTTPS” only if
   the device itself speaks HTTPS there.
5. “Access”: reachable from the internet or only in the VPN. On the right you see
   beforehand whether DNS, gateway and certificate fit.
6. “Create host”. The server fetches the certificate by itself.

WAF, login and more are set afterwards per forwarding under “Options”.

If you also want to operate the device (SSH, desktop), that is a step of its own
in the plugin “Remote access”: it needs no forwarding. For a Linux computer it
goes through “Add device” › “Linux device with agent” there.

### Routes through a gateway or a pool

Under “Domains / Routes”, “Options” on an entry opens the editor. When the
entry has a target of its own (not the domain’s), “Target type: Home Gateway
(LAN)” lets you pick in the field “Gateway” either a single gateway or – in the
second group “Gateway pools” – a pool. Switching between gateway and pool
drops the old target completely:
afterwards the entry hangs on the new one only.

When the gateway of an entry was deleted, the editor says “The previous gateway
no longer exists …” and the field is empty. Choose a new gateway or a pool –
without a target the entry cannot be saved; the message then shows right at
the field.

**UDP through a gateway.** From gateway version 1.40.0 on the gateway
forwards UDP too – e.g. for a DNS server, a game server or VoIP at home.
GateControl detects that by itself: the gateway reports the capability with
every heartbeat. In a pool only the gateways that can do UDP take a UDP entry;
on failover a UDP entry only moves to such a gateway.

If the chosen gateway cannot do UDP yet (or no gateway of the pool can),
GateControl refuses the save: “update the gateway (version 1.40.0 or later)”.
For new entries of a host “UDP” is then not available. Older UDP entries
behind such a gateway stay and show “no effect yet” in the list. Update the
gateway ([chapter 6](06-updating-a-gateway.md)) – they then work without another
step, the gateway picks them up on its next sync. Broadcast and multicast
(e.g. LAN game or device discovery, mDNS, SSDP) do not work over a UDP route.

When you delete an entry – or a whole host with all its entries via “Delete
host” – its row goes at once. If Caddy needs more than a few seconds to apply
it, the page says “deleted – the change is still being applied”; if applying
fails, the entry, or the host with all its entries, comes back with a note. How long the
page waits for Caddy is set by `GC_CADDY_ANSWER_BUDGET_MS` (default 3000, `0` =
always wait).

Where the gateways are (“Home”, “Office” …) you keep with “Locations” at the
top of the same page. As soon as there is a location, the list is grouped by
location; “Group by: Locations | Pools” switches to the view by pool. More in
[chapter 3.6](03-gateway-setup.md#36-locations).

General requirements:

- Network watch, internet quality, presence and UPS need gateway version
  **1.21.0** or later, DNS filter and home cache **1.22.0**, print & scan **1.24.0** (PDF for printers without PDF **1.30.0**, text recognition and office files **1.33.0**), radio **1.25.0** (zigbee2mqtt, Thread and sensor keys: a gateway newer than 1.31.0), local AI **1.26.0**, cameras **1.28.0**. If the gateway is
  older, the tab says so; update it then ([chapter 6](06-updating-a-gateway.md)).
- The gateway is in the home network in **host network mode** (default for the
  Pi, the Synology package and Linux with “Host (recommended)”).
- The **time zone** comes from the server (see [chapter 2.5](02-server-setup.md#25-the-values-in-env-you-really-need)).
  The card shows under “Local time” which one applies. If it says “The server
  runs in UTC”, `TZ` is missing in the server's `.env`.

## Network watch

**What for:** Finds every device in the home network, reports new devices and
checks open ports once a day at night.

**Switch on:** In the card “Network watch” (on by default from version 1.21.0).
You can switch “Check open ports” off separately. You see the devices in the tab “Network”.

**Check:** Your devices show up in the tab “Network”.

**Guests:** For the phone of a friend who visits regularly and may use the
Wi-Fi, choose **“Guest (visitor)”** under “Belongs to” and confirm with
“Confirm as guest”. A guest counts as known: no “New device” notice, not
“Watched”. But it belongs to nobody of the household, never counts for the
family presence and is not proposed in the Wi-Fi guard (it is listed last
there, marked “Guest” and unticked – you can still tick it). In the device list
it carries the badge “Guest”; the filter “Guests” shows only them. With “Edit”
you can turn it back into a household device, a person's device or “Watched”
at any time. If the phone uses a random (private) address, it may change it now
and then – the guest then shows up as a new device again.

## Internet quality

**What for:** Measures ping and loss every minute, the speed on a schedule, and
detects outages with their cause.

**Switch on:** In the card “Internet quality” (on by default). In the tab
“Internet” you set “Measure speed”: “never automatically”, “4× a day” or
“every hour”. Every hour uses a lot of data.

**Data volume:** Each gateway may use at most 12 GB of measuring volume in 24
hours. The gateway keeps track of its own use (gateways from the release with
the daily budget on) – so it is lost neither when the gateway restarts nor when
the server is updated. Once the budget is used up, the card “Speed” says from
when on measuring works again. With “every hour”, each measurement is cut to
about 200 MB per direction – download **and** upload; on fast lines this makes
it slightly less exact.

**Check:** Measurements show up in the tab “Internet”.

## Presence

**What for:** Detects assigned phones in the Wi-Fi for the family presence.

**Switch on:** In the card “Presence” (on by default). It needs the network
watch. It only works for people who switch on “My phone in the Wi-Fi” in the
family portal themselves.

**Check:** The person shows as at home when their phone is in the Wi-Fi.

## UPS status

**What for:** Reads the state of a UPS (on mains, on battery, runtime left) from
a NUT server, for example from the Synology.

**Switch on:**

1. On the Synology: “Control Panel” → “Hardware & Power” → “UPS” → enable the
   network UPS server and allow the gateway's IP.
2. In GateControl click “Set address” at “UPS status”.
3. Enter the “Address of the UPS server” (private IPv4 – in a home network
   without IPv4 a private IPv6 address such as `fd00::10`), the “Port” (usually
   3493) and optionally the UPS name (empty = the first UPS; Synology: `ups`).
4. “Save and switch on”.

**Check:** The card shows “On mains” and the battery charge.

## DNS filter

**What for:** Filters ads, trackers and malicious sites for **every** device in
the home network – also TVs and consoles. With profiles and times per person
(e.g. screen time for children: “internet off completely” or only certain
categories at certain times).

**Requirements:** Gateway 1.22.0+. No other DNS service may use port 53 on the
device (e.g. the Synology “DNS Server” package, Pi-hole or systemd-resolved).

**Switch on:**

1. Tab “DNS filter” → “Switch on DNS filter”.
2. Click “Guide” and choose your router (FRITZ!Box, Speedport, Vodafone
   Station or other router).
3. Enter the gateway address shown as the **DNS server** in your router
   (“Enter in the router as DNS server:”). On a FRITZ!Box: “Home Network” →
   “Network” → “Network Settings” → “Additional Settings” → “IPv4 Settings” →
   “Local DNS server”. If your network uses IPv6, enter the IPv6 address as well.
4. Leave a second DNS field in the router empty or enter a second gateway.
   Another address (e.g. 8.8.8.8) lets devices ask past the filter.
5. Switch the devices' Wi-Fi off and on once.
6. Create profiles and times under “Profiles”. The times use the server's time zone.

**Times:** A time applies on the chosen days from “From” to “To”. If “To” is
before “From” (e.g. 21:00 – 07:00), it goes past midnight and ends the next
morning – the day it starts on counts. For a whole day (00:00 to 24:00) tick
“All day”, e.g. “Sat–Sun all day”.

**Several sites:** Profiles, times and exceptions belong to the gateway in
whose tab you create them – not to all gateways. The gateway at home and the
one in the holiday flat or the office each have their own profiles. Only
gateways in the same home network (failover gateway, same router) share the
settings; the tab then shows “Holds for the whole home network”.

**Important:** If the gateway is off, the devices in the home network can no
longer resolve names – the internet then seems “gone”. A second gateway as a
reserve helps. If you want to switch the filter off again, clear the field in
the router **first**.

Some routers (many Speedport models, Vodafone Station) do not allow an own DNS
server. Then you enter it on the devices themselves; the guide in GateControl
explains how.

**Check:** The “Check” in the guide says “Router points to the gateway”.

**On the road (VPN devices):** the gateway's DNS filter only works in the home
network. For phones and laptops connected by VPN the server filters itself –
with the plugin "DNS-Schutz"; see [DNS protection](#dns-protection). A profile
can hold for both.

**A second gateway at home:** The filter goes for all gateways of the home network. If both were
set up differently before, the tab “DNS filter” asks: “Which ad filter holds at home?” Until you
choose, each gateway keeps its own. What is replaced is kept for a week, “Bring back” returns it.
A device that belongs to different people on the two of them is part of the same choice.

## VPN names in the home network

**What for:** Every VPN device has a name, for example
`laptop-buero.vpn.example.com` (the names here are examples; your zone is under
“Settings” → “VPN & network” → “Names in the VPN”). On the road in the VPN the
devices resolve these names by themselves. At home nobody knows them: the TV or
the PC in the home network asks the router, and it knows nothing about them.
With this function the gateway asks the server through the VPN tunnel – devices
at home then reach VPN devices by their name.

**Requirements:**

- The [DNS filter](#dns-filter) of the home network is switched on and entered in
  the router as the DNS server. Only then do the devices in the home network
  ask the gateway for names.
- Server **1.272.0** or newer and gateway **1.39.0** or newer. For an older
  gateway the switch carries a hint; it takes effect after the update of the
  gateway ([chapter 6](06-updating-a-gateway.md)).
- For a device at home to actually **reach** a VPN device (not only resolve its
  name), its way into the VPN has to lead over the gateway – as for any address
  of the VPN.

**Switching on:** tab “Functions” → “For the whole home network” → “Resolve
VPN names in the home network” (default: off). The switch holds for the whole
home network: if you have a failover gateway in the same home network, it holds
there by itself as well – also after the failover gateway has taken over. If a
requirement is missing, the switch carries a hint; you can switch it on all the
same.

**If it does not work:** when a gateway reports that it cannot ask the server’s
name service or gets no answer, the switch says so, with the reason – with the
name of the gateway when the home network has several. Until then the devices
at home do not resolve the VPN names through this gateway.

| Switch | A device at home asks for `laptop-buero.vpn.example.com` |
|---|---|
| on | The gateway asks the server through the tunnel and passes its answer on. |
| off | The gateway answers itself: “does not exist”. |

**In no case** does the gateway pass a question about these names on to the
router or to a DNS provider on the internet. So the names of your devices do
not leave the house, and no wrong answer of the public domain comes back. That
holds for every zone of the “Names in the VPN”, also for the old spelling
`gc.internal`.

If you change the zone under “Names in the VPN”, the gateway takes it over by
itself – without a restart. If the tunnel is interrupted, the devices get an
error for these names at once instead of waiting; all other names go on
working.

**What changes for `gc.internal`:** a gateway that knows the function no longer
passes questions about `…gc.internal` on to the router (which did not know the
names anyway). Other names ending in `.internal`, such as `nas.internal`, still
go to the router.

## DNS protection

**What for:** Filters ads, trackers and malicious sites for every device that
reaches the internet through GateControl's VPN – phones and laptops on the
road. The server filters itself; no second device is needed. The DNS
protection is a function of the server, not a tab of the gateway: it comes
with the plugin “DNS-Schutz” (Settings › Plugins).

The gateway's [DNS filter](#dns-filter) and the DNS protection complement each
other:

| Where is the device? | Who filters? |
|---|---|
| In the home network (Wi-Fi/LAN), without VPN | The gateway's DNS filter – when it is switched on and entered in the router |
| Connected to GateControl by VPN | The DNS protection on the server |
| VPN device with a DNS server of its own, excluded device, gateway | Nobody – see “Limits” |

A profile can hold for both (“holds at home and on the road”, see below).

**Requirements:**

- Server **1.267.0** or later.
- GateControl's internal DNS is switched on (that is the default).
- The plugin “DNS-Schutz” and a licence for it. Without a licence, or when the
  plugin is switched off, the server does not filter; the settings are kept.
- For “parents suspend for their children” and “Pause internet”: the plugin
  “Familie” (1.15.0 or later).
- For “Link to a home profile”: a home gateway with a DNS filter.
- For the screen in the apps: Android app 1.105 or later, Windows app
  GateControl Pro 1.84 or later, GateControl Community 1.50 or later. Older apps do not show it; the portal always works.

**Setting up:**

1. Open “Settings” → “Plugins” → “DNS Protection” → “Settings”. On the first
   visit the dialog “Set up the DNS protection” starts.
2. **Pick the lists.** “Ads & trackers” and “Malware & fraud” are suggested.
   The selection holds for all VPN devices and can be changed later.
3. **Switch on.** The server loads the lists, checks the filter with two probes
   and then switches the VPN devices' DNS over. The DNS stays without an answer
   for about a second.
4. **Done.** Create profiles afterwards if you need them (tab “Profiles”).

“Later” closes the dialog; you find it again with “Set up” in the plugin's
overview.

**Lists & exceptions:** The lists come from GateControl's catalogue (ads &
trackers, malware & fraud, adult content, gambling) – the same as for the
gateway's DNS filter. They are loaded again every day; “Update now” loads them
at once.

- **“Always allowed” / “Always blocked”** hold in every profile. An entry
  covers the domain and all its subdomains. When a domain is in both fields,
  “Always allowed” wins.
- **“Check a domain”** shows whether and why an address is blocked for a
  device – with the profile, the reason and the entry that hit – and offers
  “Allow for everybody” or “Allow only in the profile …”.
- Names of the own network (devices, routes, portal) are never blocked.

**Profiles:** A profile bundles lists, safe search, times and own entries. Its
members are **groups**, **people** and **devices**.

Which profile holds? **Device beats person beats group beats default:** if a
device has a profile of its own, that one holds. Else the profile of the
person the device belongs to. Else the profile of the group. Else the default
profile. When two profiles are on the same level, the one further up wins.

- **Safe search:** Google, Bing, DuckDuckGo and YouTube only return results
  suitable for minors.
- **Times:** days and a time of day during which “Social networks”, “Games”,
  “Videos” or everything is blocked. When “To” lies before “From”, the time
  runs past midnight. The server's time zone counts.
- The **default profile** has no members and cannot be deleted.
- The tab “Devices” shows for every VPN device which profile holds. “Change
  profile” gives a device a profile of its own or excludes it entirely.

**At home and on the road (linking a profile to the home network):** When your
home gateway has a DNS filter, a profile can hold in both places. Open the
profile and choose under “Link to a home profile”

- **a profile of the home network:** on saving, the profile takes its lists,
  safe search, times, “Always allowed”, “Always blocked” and people. What was
  set in the DNS protection is replaced.
- **“Create in the home network …”:** the home network gets this profile with
  its content and name.

The profile then shows “holds at home and on the road”. The fields marked
“Home” are kept in the home profile: a change in the DNS protection also takes
effect at home, a change on the gateway page takes effect on the road within
seconds. Only in the DNS protection hold the name, groups and devices.
“Unlink” separates the two again; both keep what they have. The default
profile can only be linked to the home network's default profile, and a home
profile can be linked to one profile only.

**Suspending:** When a page does not work, the protection can be switched off
for a few minutes – in the Android app (1.105 or later), in the Windows app
(Pro 1.84 or later, Community 1.50 or later; card on “Overview” and tray menu) and in the portal (tab “DNS Protection”). It switches itself
back on. Meanwhile nothing is blocked and nothing is counted for these devices.

Who may suspend for whom?

- **Everybody** for their own devices.
- **Administrators** for everybody – on the plugin's settings page for all VPN
  devices at once (5 min, 30 min, 1 h or “until I switch it back on”; “+30 min”
  extends).
- **Parents** (plugin “Familie”) also for the members of their family, but
  never for administrators.

The plugin's tab “Settings” sets who may suspend in the app (“Administrators
only”, “All users” – the default – or “Per profile”), the longest duration for
users (5 min, 30 min, 1 h – the default – or 4 h) and whether users may choose
“Until I switch it back on” (default: no). Everybody may switch the protection
back on for their own devices; a suspension for all devices is ended by an
administrator only. Every suspension is in GateControl's activity log with the
person and the duration.

**“Pause internet” of Family:** When somebody pauses a person's internet in
the plugin “Familie”, this also holds for that person's VPN devices on the road
(default: on; can be switched off under “Settings” › “Home network and
family”). Only entries of “Always allowed” answer then. Overview, device list,
portal and the Windows app (Pro 1.106 or later, Community 1.50 or later; card
and tray menu) show “Internet paused until …”; “Suspend” is not offered meanwhile,
and the pause can only be ended in “Familie”.

**Block foreign DNS and DoT:** The switch (card “Make it harder to get
around”) is **off** after the installation. Switched on, this holds for every
device that is being filtered right now:

- Queries to foreign DNS servers (port 53) are answered by the DNS protection –
  with the device's profile.
- DNS over TLS (port 853, Android's “Private DNS”) is refused. Android in the
  mode “Automatic” then uses ordinary DNS.

Untouched stay devices with a DNS server of their own, excluded devices and
gateways with the networks behind them. The rules are gone while the filter is
down, the protection is off or suspended for everybody; for a single suspended
device they are gone while it is suspended. **DNS over HTTPS (DoH) is not
blocked** – on the network it looks like ordinary HTTPS. A device with a fixed
“Private DNS” resolves no names any more while the block is on: set it to
“Automatic” or exclude the device.

**Query log:** After the installation it is **off** – the server then keeps
only counters (queries, blocked, top blocked domains), nothing per device.
Switched on, it keeps which device asked for which address when, and whether
it was blocked.

- **Retention:** 24 hours, 3, 7 (default) or 30 days. The server deletes older
  entries by itself.
- **Who may see it:** “Administrators only” or “Users see their own devices”
  (in the portal, never other people's devices).
- **Switching off** deletes the existing log and the counters per device.

**When the filter fails:** The devices' internet **goes on unfiltered**. The
server checks the filter every 2 seconds, switches back to the normal DNS
servers within a few seconds and by itself to the filter again once it
answers. Meanwhile a red notice (“Fallback”) is shown on the dashboard and in
the plugin's overview; the administrators get a notification if wanted (“When
the filter is down”, on request the users as well). “Restart the filter
service” helps when it hangs.

**Limits:** Devices that use GateControl's DNS server are filtered. Not
filtered are:

- devices with a **DNS server of their own** (entered in GateControl under
  “Peers” at the device) – the tab “Devices” shows them as “Own DNS”.
- **Excluded** devices and gateways.
- **“Private DNS”** in Android, a browser with its own DNS (DoH), a DoH server
  entered by hand, another VPN or a browser with a built-in proxy. “Block
  foreign DNS and DoT” helps against foreign DNS and DoT, not against DoH.
- Apps that are **excluded from the tunnel** in the GateControl app: their
  traffic goes past the VPN and therefore past the DNS protection.

**Children: do the rules at home hold in the VPN as well?** If a child (role
“child” in a family group) has times or blocks in the DNS filter at home, they
hold in the VPN only when the DNS protection holds them there too. If something
is missing, GateControl tells administrators in three places:

- **Dashboard**, “Needs attention”: which child, which devices, why and what
  helps. “Hide” is for all administrators, until something changes.
- **Security check**, “Rules for children in the VPN”.
- **“Add device”**, as soon as you choose a child as the owner.

The easiest way is to link the child's profile in the DNS protection with their
profile at home. GateControl locks and changes nothing by itself. A suspension
is reported only after an hour. While the VPN is off on the device, no rule
holds on the way, whatever is set here.

**Pi-hole integration removed (version 1.268.0):** GateControl no longer
connects to Pi-hole – the page “Pi-hole”, the Pi-hole settings, the API token
scopes `pihole` and `pihole:control` and the addresses `/api/v1/pihole/…` are
gone. The replacement is the DNS protection. The update deletes the stored
Pi-hole settings including the credentials, and the VPN devices use the normal
DNS servers again (or the DNS protection, when it is switched on) – no device
is left without name resolution. Where Pi-hole was set up, the dashboard says
so once. An API token that only had Pi-hole rights can do nothing any more and
is deleted; the activity log names it (“API token … deleted”). Your Pi-hole itself is not touched and can keep running in the home
network.

**Check:** The plugin's overview shows whether filtering is on; “Check a
domain” shows whether and why an address is blocked for a device.

## Print & scan

**What for:** Print at home while you are out (the boarding pass is in the
output tray when you get home) and scan from your phone – straight into Drive.
Printers and scanners stay in the home network; GateControl does not expose
them to the internet.

**Requirements:**

- Gateway 1.24.0+. If it is older, the row says “Gateway too old – needs 1.24.0”.
- A printer or scanner with AirPrint/AirScan (IPP or eSCL) in the same home
  network – nearly all devices since about 2015. Older ones do not show up.
- The plugin “Print & scan” (Settings › Plugins › Catalogue). Nothing to set up
  on the device or in the compose file – it runs inside the gateway. Only
  “Print office files” needs an extra service (see below).

**Switching it on:** Tab “Features” → area “Devices at home” → switch on
“Print & scan”. After about a minute the row lists what the gateway found
(“Found: HP OfficeJet 8020 (printer + scanner)”). “Settings in the plugin”
leads to devices, permissions, history and where scans are filed.

**Checking:** In the plugin under “Devices”, print a “Test page”. If the
printer is off, a job waits up to 24 hours and starts as soon as it is back.
If a device says “Certificate changed”, its security certificate changed (for
example after a firmware update) – confirm it in the plugin and it carries on.

### Printing from an Android phone

With the Android app 1.84.0 or later you print from any app on the printers at
home – with and without VPN. The job goes through the server and the gateway at
home. It needs the plugin “Print & scan” 1.0.1 or later and the right to print.

- **Switch on the print service (once):** Android settings › Connected devices ›
  Printing › “GateControl”. In an app's print dialog the printers are then called
  “GateControl – …” (with the printer's name).
- **Share:** share a PDF or picture › “Print with GateControl” – printer, copies,
  colour, both sides, “Print at home”.
- **No printers?** In the app under Settings › Printing › “Print through GateControl”
  the app says why (plugin not available for the app, no right, no connection).

If the printer is off, the job waits up to 24 hours (“off – prints as soon as it is on”).

### Printers without PDF (e.g. HP OfficeJet Pro 8720)

Many inkjets take no PDF over the network, only their own raster formats (PWG
raster, Apple raster/URF, PCLm, JPEG). A gateway **1.30.0** or later converts PDF
files for such printers itself when printing – to the printer's resolution,
colour, paper and two-sided printing. This applies to everything that prints
through GateControl: portal, Android print service, share, test page.

- **Switch:** in the row “Print & scan”, “Convert PDF for printers without
  PDF” (on by default). Below it the row says which printers take no PDF and
  whether this gateway converts for them.
- **“… takes no PDF. A gateway 1.30.0 or later converts …”:** update the
  gateway ([chapter 6](06-updating-a-gateway.md)). Until then only pictures
  print there; GateControl turns a PDF file down with exactly this reason.
- **“This gateway lacks the tool to convert PDF”:** the gateway's image is
  older than its version – get the current image with “Update to …”.
- **Raspberry Pi 3 or Zero:** converting takes longer there, a few minutes for
  large PDF files. It still prints; switch it off for this gateway if you
  prefer.
- A damaged or password-protected PDF cannot be converted – the job then fails
  with that reason.

### Printing office files

GateControl prints Word, Excel, PowerPoint, OpenDocument and RTF files when the
gateway turns them into a PDF first. That needs LibreOffice – a large extra
service, so it is switched on per gateway. Plain text files (`.txt`) always
work, also without it.

- **Requirement:** gateway **1.33.0** or later (else “… need a gateway 1.33.0
  or later”).
- **Switch on:** in the row “Print & scan”, tick “Print office files”. Below
  it says what it costs: a ≈ 200 MB download once, ≈ 700 MB on disk, up to
  ≈ 500 MB of memory while converting.
- **“… need the current compose file once”:** click “Download
  docker-compose.yml” and use the file as when setting up (Synology: rebuild
  the project). The Raspberry Pi sets the service up by itself (“being set up”
  – a few minutes the first time).
- **“Office files work now”:** in the portal, in the Android app (Share › “Print
  with GateControl”) and everywhere else these files can be printed now. The
  page count shows in the history after converting.
- **Little memory (below 2 GB) or a Raspberry Pi 3/Zero:** it works, converting
  just takes longer. A hint, not a ban.
- The service has no network and no rights; macros in documents do not run.

### Text recognition for scans

With “Text recognition for scans (searchable PDFs)” people can choose
“Searchable PDF” when scanning in the plugin: the PDF in Drive then has
invisible text over the picture – searching, selecting and copying work, and
Drive's search finds the document by its content. German and English are
recognised.

- **Requirement:** gateway **1.33.0** or later; the text recognition is in the
  image (≈ 45 MB), no extra service.
- **Switch on:** in the row “Print & scan”, tick “Text recognition for scans”.
  One gateway with it is enough – also for scanners at other gateways.
- **Duration:** 1–3 seconds a page on a PC, about a minute on a Raspberry Pi 3
  or Zero. Only one text recognition runs at a time; the scan itself is there
  at once. If it does not work (too long, gateway off), the plugin files the
  normal PDF and says so.
- **“This gateway lacks the text recognition”:** get the current image via
  “Update to …”.

### Paper, tray and print status

When a printer names its paper sizes and trays (gateway 1.33.0 or later),
people can choose A4, A5, Letter or photo paper (10 × 15 cm) in the plugin and
the Android app and – in the plugin – the tray (e.g. “photo tray”). What the
printer does not name is not offered; it then prints on its default paper.
When the printer stops while printing, the reason shows in the history and in
the Android app (“out of paper”, “cover open”, “paper jam” …); it goes away when
it carries on. Printers that name only PCLm besides JPEG (some HP models) now
get PDF files as PCLm.

### Printer not found

Below the switch the row shows what the last search saw (“Last search today
12:03: mDNS answers 14, print/scan services 3, devices 1”); “Search again”
searches at once.

- **“This gateway does not report yet …”:** the gateway is older than the
  improved search – update it first ([chapter 6](06-updating-a-gateway.md)). Older
  versions miss many printers next to the host's avahi/Bonjour (Synology,
  QNAP).
- **“mDNS answers 0”:** the search does not reach the gateway – for example
  when the container does not run in the host network, the Wi-Fi filters
  multicast or the printer is in the guest Wi-Fi or another VLAN.
- **“dropped: other subnet”:** the printer has an address outside the
  gateway's home network. On its own the gateway only talks to devices in its
  own LAN – enter the address (next point).
- **Add it by IP address:** “Printer not found? Add it by IP address” → enter
  the address (it is in the printer's network menu or in the router's device
  list) → “Add” → “Save”. The gateway then asks the device directly (IPP on
  port 631 or 443, eSCL on 80 or 443). Private addresses only (10.x,
  172.16–31.x, 192.168.x), at most 16; best make the address a fixed one in
  the router. The window shows for each address whether the gateway reached
  it.

## Cameras

**What for:** cameras in the home network (e.g. Reolink, Tapo, Hikvision –
anything with ONVIF or RTSP) in the plugin “Door & Camera”: snapshots, the live
picture through GateControl, clips on motion. No vendor cloud – pictures and
clips stay on the gateway (on a Synology: on the NAS).

**Requirements:**

- GateControl server 1.240.0+ ([updates](02-server-setup.md#29-setting-up-updates)).
- Gateway 1.28.0+. If it is older, the row says “Gateway too old – needs 1.28.0”.
- Switch **ONVIF** or **RTSP** on in the camera:
  - Reolink: app or web interface › Settings › Network › Advanced › Server
    settings › ONVIF and RTSP on (ONVIF port usually 8000).
  - Tapo: app › camera › Settings › Advanced › create a **camera account** – its
    user and password go into GateControl (not your TP-Link account). ONVIF port 2020.
  - Others: look for “ONVIF” or “RTSP” in the camera's manual.
- The plugin “Door & Camera” (Settings › Plugins › Catalogue) 1.6.0 or later.
- Synology/Linux: the current compose file with the service `kameras` once
  (ffmpeg only, ≈ 80 MB). Without it the row offers “Download docker-compose.yml” –
  download it and recreate the project
  ([chapter 6](06-updating-a-gateway.md#63-synology-renewing-the-compose-file)); search,
  test picture and motion events work already, the live picture and clips do not.
  A folder of the NAS for the clips is chosen in the row under “Storage and networks”
  (see “Recordings”). The Raspberry Pi image adds the service itself;
  older images (before gateway 1.28.0) need a new image for it.

**Switching on:** tab “Features” → “Devices at home” → “Cameras”. Then in the
plugin “Door & Camera” › “Add camera”: the gateway searches for cameras (“Reolink
E1 Zoom · 192.168.1.73 · ONVIF – newly found”) or you enter an `rtsp://…` address,
plus name, user and password of the camera. “Connect and test” shows a test picture;
only then is the camera stored. The password stays encrypted on the server and goes
to the gateway only.

**Cameras with HTTPS** (gateway 1.29.0+, GateControl 1.242.0+, plugin 1.7.0+): when a
camera offers ONVIF only over HTTPS, the gateway finds it by itself (port 443 last) – or
you tick “HTTPS” when adding it. The certificate is **always checked**. Most cameras have
a self-signed certificate; then the test says “The camera's certificate is not trusted”.
Only if you trust the camera in your home network, tick “Do not check the certificate”
there (per camera, can be switched back under “Recordings”). The connection stays
encrypted and still goes to the camera's address only.

**Recordings:** per camera “on motion (people, cars, animals)”, “on motion, only when
nobody is at home” (from the family's presence – when it is unknown the gateway does
not record) or “never – live picture only”. A clip starts 5 seconds before the motion
and ends 10 seconds after it (2 minutes at most). Motion, people and vehicles are
detected by the **camera itself** (ONVIF events) – the gateway does no image analysis.
Keep 7, 14 or 30 days; with less than 1 GB free the gateway records nothing new. Clips
are in the Docker volume `cam-recordings`. **Changing the folder** (GateControl
1.242.0+): row “Cameras” › “Storage and networks” › “Folder for clips”, e.g.
`/volume1/kameras` (create the folder in File Station first). Then “Download
docker-compose.yml” and recreate the project – no SSH, no `.env`. The row says “Clips
in the folder /volume1/kameras”; while the gateway still uses the old storage (gateway
1.29.0+ reports it) it says “takes effect with the new compose file”. On a Raspberry Pi
the clips stay on the SD card. A `GC_CAMERA_DIR` already set in the `.env` still wins.

**Live picture:** only when the phone or PC is in the **VPN** (or in the server's own
network). On the road without VPN the portal and the app show a new snapshot every 10 seconds. In the
portal Safari and Edge/Chrome on phones play the picture themselves; **Firefox** and
Chrome/Edge on the PC play it from GateControl 1.242.0 through the built-in player (Media
Source Extensions, no external library). H.265 cameras do not play in many browsers –
choose the sub stream (usually H.264) then. A push with a snapshot for people comes at most
once per camera every 5 minutes, with the button “View”; everybody can switch it off for
themselves per camera (portal tab “Door” and the apps, plugin 1.7.0+).

**Hints instead of bans:** on a Raspberry Pi 3 B+ the row says “Cameras: at most 1 camera
with motion detection”, on a Pi 4 “at most 4”. Switching on stays possible. Cameras
outside the gateway's own home network (e.g. a camera VLAN) are reached only when that
network is listed under “Storage and networks” › “More networks for the camera search”
(private networks, /16 to /30, at most 8; API `PUT /api/v1/gateways/:id/features { cameras: { subnets } }`).

**Privacy:** the gateway records sound only when you switch it on per camera – recording
conversations is only allowed with everybody's consent. Who may see which camera is set in
the plugin under “Permissions” (column “sieht”): only these people see it in the portal and
in the app, get the push and find the clips.

## Convert videos

**What for:** Some videos do not play on every device – above all H.264 with
10 bit (“High 10”): phones, Fire TV and Windows cannot play them themselves, and a
NAS like the DS918+ cannot convert them smoothly while they play. With “Convert
videos” the NAS converts such files **at night** with its Intel graphics into H.264
with 8 bit. Sound, subtitles, chapters and fonts stay as they are, the file stays
MKV. Which videos and when is decided by the plugin “Media” (page “Convert”).

**How it works:** The new file replaces the original under **the same name** –
Jellyfin keeps “watched” and the progress. The original stays in the folder
`.gc-papierkorb` of the same share until its time is up (14 days by default, set in
the plugin) and can be restored in the plugin with one click. Before the swap the
service checks the new file (tracks, chapters, duration, 8 bit) and plays it through
once; if anything goes wrong, the original stays where it is. While somebody watches
through Jellyfin, the plugin pauses the conversion.

**Requirements:**

- Gateway 1.50.0+ on a device with an Intel or AMD processor (64 bit) and Docker,
  e.g. a Synology DS918+. With an older gateway the row says “Gateway too old – from
  1.50.0”. The Raspberry Pi has no such service.
- For fast conversion Intel graphics (`/dev/dri/renderD128`). Without them it only
  works when you switch on “Allow without graphics (slow)” – an episode then takes
  hours instead of minutes.
- The plugin “Media” (Settings › Plugins › Catalog) in the version with the page
  “Convert”. When installing it GateControl asks for the permission **“Convert
  videos”** – it may replace files in the chosen media folders and is marked as a
  sensitive permission.

**Setting it up (Synology):**

1. **Create an own user:** DSM › Control Panel › User & Group › “Create”, e.g.
   `gc-umwandeln`, without access to applications. Under “Assign shared folders
   permissions” give **read/write only** to the media share(s), “No access” to all
   others.
2. **Look up the numbers** (SSH or task scheduler): `id gc-umwandeln` shows e.g.
   `uid=1034 … gid=100`.
3. **Switch it on:** Gateway › tab “Features” › “Devices at home” ›
   “Convert videos”. Under **“Folders and user”** enter the media folders – exactly
   the path Jellyfin knows as well, e.g. `/volume2/mediathek` (at most 8, none inside
   another) – and the UID and GID from step 2.
4. **Download docker-compose.yml** (button in the row) and rebuild the project in
   the Container Manager ([chapter 6](06-updating-a-gateway.md#63-synology-renewing-the-compose-file)).
   The file contains the service `umwandeln` with your folders (inside the same path
   as outside), the user and the group of the graphics device the gateway reported
   (on DSM 7 usually the group `videodriver`). Do not change the permissions of
   `/dev/dri/renderD128` – no `chmod 666`.

**What the row shows:** the media folders and the user, what the gateway found
(“Found: Intel iHD … · graphics device (group 937) · methods VAAPI (ICQ, QVBR) · 1.8 TB
free”), whether a video is being converted, how many jobs wait and how much lies in
the trash. Hints instead of bans:

- **“The service lacks the group of the graphics device”:** The gateway reports the
  right group – the new docker-compose.yml adds it.
- **“A media folder is not mounted in the service yet”:** You added a folder; it takes
  effect with the new docker-compose.yml.
- **“A media folder is read-only”:** The user from step 1 has no write access to the
  share.
- **“No usable graphics found”:** Without `/dev/dri/renderD128` the docker-compose.yml
  leaves out the lines `devices:`; videos are only converted with “Allow without
  graphics”.

**Space:** Before each job the service checks the free space (size of the original
× 1.2 + 2 GB, after that at least 20 GB and 5 % stay free). If it is not enough, the
plugin shows “not enough space” and tries again in a later night. With Btrfs
snapshots the space of an original is only freed when the snapshots expire as well.

**Gateway update:** An update of the gateway at night restarts the running
conversion – the file starts from the beginning, a swap that already happened counts
as done.

**Security:** The service has no network, no privileges, never runs as root and can
only write to the mounted media folders. It sees no API key; only the plugin on the
server talks to Jellyfin. Server, gateway and service each check the paths (no
symbolic link, only below the chosen folders).

## Radio (Zigbee, Bluetooth, Thread)

**What for:** Zigbee lights, plugs and sensors (IKEA, Philips Hue, Aqara …) through a
radio stick on the gateway, Bluetooth thermometers (BTHome, Shelly BLU, Xiaomi – encrypted
ones too) and a Thread network for Matter devices. You switch everything in the tab
“Radio” – without SSH and without `settings.txt`.

**Requirements:**

- Gateway 1.25.0+. If it is older, the row says “Gateway too old – from 1.25.0”.
  zigbee2mqtt, Thread and keys for encrypted sensors need a gateway **newer than
  1.30.0** – otherwise the tab says “gateway update needed”.
- Zigbee with **deCONZ**: a radio by dresden elektronik – ConBee II/III on USB or
  RaspBee II on the Pi header.
- Zigbee with **zigbee2mqtt**: for sticks deCONZ does not speak – Sonoff ZBDongle-E/-P,
  Home Assistant SkyConnect/ZBT-1/ZBT-2, CC2652 and EFR32 sticks (a ConBee works too).
  zigbee2mqtt talks through the gateway's MQTT broker; the tab offers “Switch on edge and
  MQTT” while it is off.
- **Thread:** a stick with **RCP firmware** (OpenThread): SkyConnect/ZBT-1, ZBT-2,
  ZBDongle-E or an nRF52840 dongle.
- **A stick serves one radio only.** On “Automatic” Zigbee gets a stick first, Thread
  another one. With a single multi stick Thread says “stick busy”. The list “Radio
  sticks” in the tab shows which stick serves what and what it suits – and there you can
  set it by hand if you like (see below).
- **Firmware:** multi sticks (SkyConnect, ZBDongle-E) do Zigbee *or* Thread – depending on
  the firmware. The gateway cannot see it; you change it in the browser with the maker's
  web flasher.
- **Synology/Linux:** the services (deCONZ, zigbee2mqtt, border router) come with the
  compose file. If one is missing, the tab shows “Download docker-compose.yml” – download it
  once and recreate the project ([chapter 6](06-updating-a-gateway.md)).
- **Raspberry Pi image:** nothing to do; the gateway starts the services itself. On a Pi 3
  or Zero (up to 1 GB) zigbee2mqtt (≈ 120 MB) and the border router (≈ 60 MB) run as well –
  the tab only points out that memory can get tight.
- Bluetooth: built in (the Pi from this image on) or a USB Bluetooth stick. A NAS usually
  has no Bluetooth.

**Switching on:** tab “Features” → “Devices at home” → switch on “Radio (Zigbee,
Bluetooth, Thread)”, or Zigbee, Bluetooth and Thread one by one in the tab “Radio”. At
Zigbee you choose the **Zigbee service**: “deCONZ” or “zigbee2mqtt”. deCONZ starts as
“automatic”: it runs as soon as a ConBee or RaspBee is detected. If a stick only suits
zigbee2mqtt, the tab says so.

**Setting sticks by hand:** In the tab “Radio” under “Radio sticks” every stick has
“Use for” with “Automatic (default)”, “Zigbee”, “Thread” and “do not use”. The choice
wins; “Automatic” only hands out the remaining sticks. The gateway knows the stick by its
serial number (an ID like in `/dev/serial/by-id`) – also after plugging it into another
socket. If a stick has no serial number of its own, the choice holds for the USB socket
(the tab says so). No SSH: the gateway hands the chosen stick to the service (deCONZ,
zigbee2mqtt, border router) itself.

- **If a chosen stick is not plugged in**, it stays in the list as “not plugged in” and
  the radio waits for it (“stick missing”) – it takes no other stick, so zigbee2mqtt does
  not start a new network on a different stick. Plug it back in or set it to “Automatic”.
- **Hints, not bans:** two sticks for the same radio – the one chosen first counts, the
  other stays free. A radio is off – the stick is taken once it is on. If the detection
  says the stick does not fit (deCONZ on a non-ConBee, Thread on a stick without known RCP
  firmware), the gateway takes it anyway – handy after reflashing. Only zigbee2mqtt cannot
  drive a stick without a matching adapter at all (“stick does not fit”).
- “do not use”: no service touches the stick – e.g. for a stick another program on the
  same machine uses.
- Needs a gateway **newer than 1.33.1** (that is 1.34.0 or later). On older gateways the
  choice is locked with a hint on the version; they keep assigning automatically.

**Pairing devices:** in the tab “Radio”, at Zigbee, “Start pairing” – GateControl
searches for 3 minutes. Put the device into pairing mode (usually hold its button for
5 s). The new device shows up as “new”; “Name it in Smart Home” opens it in the Smart
Home plugin. With deCONZ: if Smart Home is not connected yet, “Add to Smart Home” creates
the route, opens deCONZ briefly and the plugin connects the gateway right away
([chapter 4](04-edge-and-smart-home.md#zigbee-with-deconz-raspberry-pi)). With zigbee2mqtt the devices show up in Smart Home by
themselves (source “Radio” of the gateway); the tab lists them with their values,
“Remove” takes a device out of the Zigbee network.

**Bluetooth sensors:** the gateway only listens, it connects to nothing. New sensors
appear as “unknown” – “Take over” and give them a name (e.g. “Basement”); only sensors
you take over show up in Smart Home, the neighbours' stay out. **Encrypted sensors**
(BTHome with a key, e.g. Shelly BLU with encryption; Xiaomi stock firmware with a
bindkey) show “key missing”. Enter the key (32 characters) when taking them over or with
“Enter key”. GateControl stores it encrypted and hands it only to this gateway – never into
the configuration or a log. Then they show “decrypted” with their values, with a wrong key
“wrong key”. Older Xiaomi sensors with the old encryption (before MiBeacon v4) do not work.

**Thread / Matter:** switch Thread on – the gateway starts the OpenThread Border Router. If
it has no network yet, choose “Create network” or “Join existing network” (paste the
dataset of another border router, e.g. from Home Assistant › Settings › Thread). While the
network runs, the tab shows its name, channel and PAN; “Show dataset” hands out the access
for a Matter controller (only give it to your own devices). **For Matter over Thread you
still need a Matter controller** (Apple Home, Google Home, Home Assistant with the Matter
server) that takes the devices in – GateControl does not commission Matter devices itself
yet. If the gateway host does not forward IPv6, the tab says so: without
`net.ipv6.conf.all.forwarding=1` on the host, controllers in the home network do not find
the Thread devices. Matter devices on Wi-Fi already work through Smart Home.

**If something is stuck:** “approval needed” means deCONZ has a Phoscon password and does
not let GateControl in – once in Phoscon (port 8090 of the gateway, with “Share with Amazon
Alexa” port 80) Gateway › Advanced ›
“Authenticate app”, then “Try again”. “MQTT off” at zigbee2mqtt: “Switch on edge and MQTT”.
If zigbee2mqtt or the border router keeps stopping, the stick's firmware usually does not
fit (Zigbee firmware for zigbee2mqtt, RCP firmware for Thread). “Stick missing”: the stick
chosen by hand is not plugged in – plug it back in or set it to “Automatic” under “Radio
sticks”.

### Share with Amazon Alexa

**What for:** Amazon Echo/Alexa should find the Zigbee lamps, plugs and sensors of the
gateway (“Alexa, turn on the hallway light”). Alexa finds them only through Phoscon's Hue
bridge emulation – and that only works when Phoscon runs on **port 80**. On the Raspberry
Pi, port 80 otherwise belongs to the gateway's page in the home network.

**Requirements:**

- **Raspberry Pi image** with RaspBee or ConBee and the Zigbee service **deCONZ**. With
  zigbee2mqtt the switch is greyed out (“Only works with deCONZ/Phoscon”). Docker on a NAS
  or a Linux machine and Proxmox (LXC) do not show it.
- A gateway that knows the switch; the deCONZ service needs the compose file from host
  update 1.64.0 on. If it is older, the card says “For Alexa the deCONZ service on the Pi
  needs the new compose file” – it comes with the next gateway update.
- A **Phoscon password** (Phoscon asks for it when you open it the first time).
- Echo and gateway in the same home network (Alexa searches via UPnP, which does not cross
  routers).

**Switching on:** tab “Radio” → Zigbee card → **“Share with Amazon Alexa”** (default: off).
The gateway frees port 80 and restarts deCONZ on port 80 (takes a few seconds). Then:

- **Phoscon:** `http://<address of the gateway>` (no port). The WebSocket stays on 8091.
- **The gateway's page in the home network:** only `http://<address of the gateway>:8642`
  – it shows the note “Shared with Amazon Alexa”.
- **Routes:** routes to Phoscon of this gateway (e.g. the one of “Add to Smart Home”) are
  moved from 8090 to 80 by GateControl itself, and back when you switch off. The Smart
  Home plugin follows the route; nothing to do there.

**In the Alexa app:**

1. If you had another gateway in Alexa before (e.g. an old Phoscon box), delete its
   devices in the Alexa app, otherwise they show up twice.
2. In GateControl press **“Pair Alexa (60 s)”** (shown once Phoscon runs on port 80). It
   opens deCONZ for new apps for 60 seconds – Alexa creates its own access. Alternatively
   in Phoscon › Settings › Gateway › Advanced › “Authenticate app”.
3. Within those 60 seconds tap **“Discover devices”** in the Alexa app (or “Alexa,
   discover devices”).

**Switching off:** switch off – Phoscon runs on port 8090 again, the gateway's page gets
port 80 back. The devices in Alexa stop responding.

**If Alexa finds nothing:** does Phoscon open at `http://<address of the gateway>`? Phoscon
password set? “Pair Alexa” pressed and searched within 60 seconds? Echo in the same network
(no guest Wi-Fi, no client isolation)? Then search again.

### Updating the firmware of the radio module

**What for:** You update the firmware of **RaspBee II, ConBee II and ConBee III** (with
deCONZ) right in GateControl – without Phoscon, without SSH and without unplugging the
stick.

**Requirements:** gateway **1.62.0** or newer (older ones show “from gateway 1.62.0” at
Zigbee). On Synology/Linux the service `deconz` needs the watcher of the current compose
file – if it is older, the Zigbee card shows “Download docker-compose.yml”; download it
once and recreate the project. On the Raspberry Pi the watcher and the RaspBee reset
belong to the **host parts** on the Pi: with the host updater they come with the next
gateway update (“Comes with the update”); a Pi with an older image needs it once – the
Zigbee card then says “New Pi image needed” and shows the retrofit command
([6.5](06-updating-a-gateway.md#65-raspberry-pi-flashing-a-new-image)).

**How it works:**

1. Once a day the gateway compares the running firmware with the newest checked one. If
   there is a newer one, the Zigbee card says **“Firmware update available”** with
   “Installed … · available …” and when it last checked; in the gateway list the gateway
   carries the badge **“Zigbee update”**. Nothing is ever written by itself.
2. **“Update firmware …”** shows the module, the installed and the new version. It takes
   **about 2 minutes**; during that time Zigbee is off (lamps do not switch, sensors report
   nothing, chains with Zigbee devices wait). Tick the box, then “Update now”.
3. Before that, GateControl always makes a **backup of the Zigbee network** (like
   “Backup” in Phoscon, with the network key). The last three stay on the gateway;
   “Download backup” is for admins only.
4. The window shows the steps (back up, download and check the firmware, stop deCONZ,
   write, start deCONZ, check). **You can close it** – the update keeps running on the
   gateway, its state is shown in the Zigbee card. Do not switch the gateway off now and
   do not unplug the stick.
5. Afterwards it says whether channel and network stayed the same and how many devices
   are back. Battery devices often report only after a few minutes.

**Where the firmware comes from:** every gateway release carries a list of checked
versions with SHA-256. The gateway downloads the file from the manufacturer (dresden
elektronik) only for the update and writes exactly this file – never an older version.

**Locked while the home alarm is armed:** as long as the home alarm (Wi-Fi guard) of this
home network is armed, GateControl refuses the update – Zigbee sensors would report
nothing for 2 minutes. Disarm it for a moment in the tab “Wi-Fi guard”, update, arm it
again.

**If something goes wrong:** if writing fails, deCONZ keeps running with the old firmware
– try again later. If the module does not answer at all: cut the power of the Pi or the
stick for 10 seconds, then “Update firmware” again (the module waits in its boot loader).
If channel or network changed and devices do not come back: restore the backup in
Phoscon under Gateway › Backup. Other sticks (zigbee2mqtt): GateControl only shows the
version – use the manufacturer's tool for an update.

The activity log lists every start (with person and version), the outcome, a refusal
because of the home alarm and every download of a backup.

### Resetting a lamp (Touchlink)

**What for:** bring a lamp from another Zigbee network (Hue Bridge, IKEA gateway …) to
this gateway – without switching it off and on five times. Works with deCONZ and with
zigbee2mqtt, with many lamps (Philips Hue, IKEA, Ledvance/Osram, Innr), mostly not with
sensors, switches and Tuya devices. Needs gateway **1.62.0** or newer.

1. Zigbee card → **“Reset a lamp (Touchlink) …”**.
2. Hold the lamp at most **50 cm** from the gateway (or bring the gateway to the lamp),
   switch it on, switch other lamps nearby off.
3. **“Search”** – about 15 seconds (zigbee2mqtt up to 2 minutes). The list shows the
   lamps with their signal strength, the strongest on top. Lamps that already belong to
   this gateway do not show up.
4. First **“Let it blink”**, then **“Reset”** – so you surely hit the right lamp.
   Resetting deletes its settings in the old network.
5. Then the gateway opens the network by itself for **60 seconds** – no extra click on
   “Start pairing” needed. The lamp blinks briefly and shows up in Smart Home.

Touchlink has a very short range on purpose – so nobody outside can reset your lamps.
Every reset is in the activity log.

### Zigbee diagnosis

**What for:** when a switch “sometimes” does nothing or a motion sensor often does not
switch the lamps on: the diagnosis shows how well the Zigbee network runs, which devices
have trouble and why – with a concrete recommendation for each finding. For
administrators only, in the tab **“Radio”** below the cards. Needs gateway **1.67.0** or
newer (otherwise it says “from gateway 1.67.0”).

**Honestly first:** deCONZ (Phoscon) does not give out the signal quality of single
links (LQI/RSSI) or the neighbour tables over its interface. With deCONZ the diagnosis
therefore works with “last seen”, reachable and drop-outs, battery, the events in real
time and the state of the gateway. With **zigbee2mqtt** there is also the link quality
per device and a real network map.

What you see:

- **Overall score** from 0 to 100 (good, fair, poor) with “devices reachable”,
  “drop-outs in 24 h”, the channel with a proposal and the deCONZ restarts in 7 days.
  A click on a figure jumps to its part. The gateway works it out every 15 minutes,
  **“Check again”** at once.
- **Findings and recommendations**, red first – e.g. “Router gone every day at the same
  time” (lamp at the wall switch), “Many drop-outs”, “No permanent router in
  Conservatory”, “Wi-Fi sits on the Zigbee channel”, “USB 3 device right at the Pi”,
  “Undervoltage at the Pi” or “Chain … runs on the server”. With the matching buttons:
  “Show device”, “Pair again …”, “Open chain”, “Change channel …”.
- **Room view** (deCONZ): the devices by room with a traffic light and “R” for routers.
  Rooms and names come from the Smart Home plugin, otherwise the names from deCONZ.
  There are no lines, because deCONZ does not tell who talks over whom. The picture
  still shows what matters most: does every room with battery devices have a router
  that always has power?
- **Network map** (zigbee2mqtt): lines coloured by link quality (good from LQI 130, fair
  60–129, weak below 60), end devices dashed at their router. **“Take the map again”** –
  at most every 10 minutes, because the query causes radio traffic itself.
- **Device list**, sorted by state, filtered by room and kind. “Drop-outs” counts how
  often a device went from reachable to unreachable in 24 hours. A click on a device
  shows its **history over 7 days** (one box per hour) – patterns such as “gone every
  night” stand out.
- **Radio channels and Wi-Fi:** the Zigbee channels 11–26 with the Wi-Fi networks the
  gateway receives above them – only channel, width and strength, **no network names and
  no addresses**. Measured every 6 hours and with **“Measure Wi-Fi again”**. Without
  built-in Wi-Fi it says “The Wi-Fi around cannot be measured”.
- **Sources of interference at the gateway:** USB 3 devices, undervoltage, the Pi’s
  Wi-Fi, deCONZ restarts, firmware of the radio module, the link to the radio module and
  Bluetooth. On a NAS or Linux the rows that cannot be measured there are missing.

**Changing the channel (guided, never automatic):** deCONZ announces a change of the
channel to the routers only. Battery devices (switches, motion sensors) sleep and have
to find the new channel themselves – some do not manage (known for older Aqara/Xiaomi
and some Tuya devices) and have to be paired again. Often it is easier to set the
**Wi-Fi router to channel 1, 6 or 11**; that costs no pairing.

1. **“Change channel …”** shows the current and the proposed channel (with deCONZ only
   **11, 15, 20 or 25** – deCONZ takes no others) and how many routers and battery
   devices are affected.
2. Choose **now** or **tonight at 03:00**. A backup of the Zigbee network is always made
   first. Tick the box, **“Plan the change”**.
3. The progress shows the backup, the announcement to the routers, the switch and how
   many devices report back. Closing the window is safe.
4. The **check** runs for 24 hours and lists the devices that did not follow – each with
   **“Pair again …”** (opens the network for 3 minutes; name, room and chains stay).
   **“Back to channel …”** is the same change in the other direction.

The change is locked while the **home alarm is armed** (Zigbee sensors would be silent
for some minutes), during a **firmware update** and when **deCONZ is not running**. A
change planned for 03:00 is checked again shortly before; if it cannot run then, a
notice comes and it is dropped. With zigbee2mqtt there is only the recommendation and
this guide – depending on the stick every device has to be paired again after a change.
Start, lock, cancel and result are in the activity log.

**Notifications (topic “Zigbee radio”):** on by default for administrators, adjustable
under Notifications › Rules:

- Device not seen any more – routers after 1 hour, battery devices after twice their
  usual interval (at least 25 hours).
- A router is gone for long every day at the same time (“wall switch?”) – once, not every
  day; again after 7 days without this finding. Short drop-outs every day at the same time
  (or gone while other routers in the same room were reachable) come as the milder “Router
  drops out every day” – more likely a weak radio link. A device counts as gone only after
  10 minutes in a row; the gateway's own Wi-Fi scan, backup and restarts do not count.
- deCONZ restarted or the radio module was disconnected.
- Undervoltage at the Pi.
- After a change of the channel: devices that did not follow (after 30 minutes and after
  24 hours), and a planned change that could not run.

“Battery low” still comes from the Smart Home plugin and not twice.

**Timeline “What happened?”:** the gateway keeps what the Zigbee devices reported for
48 hours (only on the gateway, at most 5000 entries). The Smart Home plugin shows per
logic chain whether the trigger arrived, the chain fired and the device reacted.
GateControl fetches the entries only when you look at them.

**What is technically not possible:** signal per device and a network map with lines
with deCONZ, measuring how busy the Zigbee channels are (other sources such as baby
monitors or microwaves do not show in the channel view), the transmit power, and a
guarantee that every device follows a change of the channel – no Zigbee system has one.

## Wi-Fi guard (home alarm)

**What for:** The gateway notices when Wi-Fi devices such as cameras are cut off
the network – by a deauth attack, a jammer or a power cut – and warns your phone
at once. The message comes in the topic **"Home alarm"** of the notifications.

**Switching it on:**

1. "Gateways" → your gateway → tab **"Wi-Fi guard"**.
2. Switch "Outage watcher" on.
3. Tick the cameras under "watched devices" (16 at most). The list comes from
   the network watch, which must be on.
4. Choose "Alarm from": 2 devices (default), 3 devices or all.

**Which device is which?** Under each name the tab shows the device's **MAC
address**, e.g. "Ring · aa:bb:cc:00:00:11 · learning day 1 of 7", with "Copy"
next to it. Many manufacturer apps show this address as well – the Ring app for
example under "Device Health". Compare the two and give the device a name you
recognise with **"Rename"**. The name applies to the whole home network: in the
device list "Network", in the tab "Wi-Fi guard", in the log and in the home
alarm notifications. An empty name goes back to the host name. "private address,
may change" means the device uses a random address; it can change after a
restart or a new connection. The tab shows no IP addresses.

**What happens:** The gateway checks the devices every 15 s (neighbour table,
unicast ARP, one ping). A device counts as gone after 3 checks without an answer
(≈ 45 s). When as many devices as "Alarm from" are gone within 60 s, the alarm
**"medium"** ("Several devices unreachable") comes with the likely cause: if the
router is gone too, "router or power", otherwise "radio interference or access
point". A single device that is gone only shows in the event log. Once every
device has been back for 60 s, a silent **all clear** follows with the duration.

**Alarm "high"** comes with the radio sensor (USB Wi-Fi stick on the Pi, stage 2):
when it sees a deauth flood while a watched device is gone (± 2 min), the alarm
"high" rings even in "Do not disturb". A flood alone is "medium" ("Deauth attack,
devices still connected").

**Setting up the radio sensor:**

1. Plug a USB Wi-Fi stick with **MediaTek MT7601U** (2.4 GHz only, about 5–10 €)
   into the Pi, ideally on a short extension cable. The Pi must be on Ethernet.
   The gateway finds the stick while running; the card "Radio sensor" shows the
   chip, the band and whether monitor mode works. Other sticks with monitor mode
   work too, Realtek sticks mostly don't ("stick unsuitable").
2. Switch "Radio sensor" on. It first looks for your own networks: those the
   devices of the outage watcher are connected to. The page never shows
   neighbouring networks and no addresses – only name and band.
3. Under "Network" choose which networks it guards (none = automatically the
   networks of the watched devices); "Search again" after changing the router.
4. "Channel": "Follow the network" (default) or fixed. Better set a fixed channel
   in the router.
5. "Sensitivity": Low (≥ 50 frames in 10 s or 20 to everyone, for mesh and
   apartment buildings), Medium (≥ 20 or 5, default) or High (≥ 8 or 2).

The sensor only listens and stores no content – only counters, channel and
signal strength. If the disconnect frames are far (≥ 15 dB) from your router's
signal, "probably spoofed" is added. If the stick is unplugged or hangs, a
watchdog restarts it up to three times; then "Radio sensor failed" comes in the
topic "Home alarm", and a silent all-clear once it is back. With the outage
watcher on the Synology, the radio sensor stays on the Pi – both work together.

**Battery cameras:** Newly watched devices learn for 7 days. A device with
dropouts is marked ("learning: 2 dropouts") and with the tolerance "automatic"
gets 90 s instead of 45 s. You can set the tolerance per device or untick it.

**Where it runs:** There is exactly one outage watcher per home network. With a
gateway on the Synology and one on the Pi, choose the Synology under "Outage
watcher runs on" – it then checks the Pi with the radio sensor as well.

**Who gets the message:** All admins by default. Under "Notifications" →
"Rules" → "Home alarm" you can add more people or groups; the home alarm is not
admin-only. The message names devices, never MAC addresses – the MAC only shows
in the tab, which only admins see.

**Log:** Every outage, all clear and single device is in the event log of the
tab, also without a push. It keeps 90 days, at most 1000 events per gateway,
figures only.

**Plugins:** A plugin with the permission "Receive home alarm events" (for
example Smart Home) learns when a "medium" or "high" alarm starts and when the
all clear comes – with level, kind, gateway and the number of devices, never
device addresses or names. The permission is shown in the install dialog; an
update that newly needs it asks again.

**Limits:** Detection is no protection. Switch on PMF (802.11w) and, where
possible, WPA3 in the router and connect the gateway by cable. If the internet
at home fails, no Wi-Fi warning gets out, only "Gateway offline" – which then
says "Wi-Fi guard cannot report".

## Backup line

**What for:** if the landline fails, the gateway keeps its connection to the
server through an LTE or 5G router in the home network. Alarms still get
through. Tab **"Backup line"** of the gateway, off by default. Set-up, sequence,
costs and troubleshooting: [chapter 8](08-backup-line.md).

## Local AI

**What for:** An AI model in the home network instead of the cloud. Drive and Mail
use it to summarise documents and mails, sort them and suggest replies – the
content never leaves the house and nothing costs money. In return a model without
a graphics card answers more slowly (seconds to minutes) and can do less than the
big cloud models; it does not understand pictures (those still go to the cloud when
“Send pictures” is on).

**Two ways:**

- **On a gateway:** GateControl downloads the model to the gateway and starts it
  there (service “ki” with Ollama). Sensible from about 4 GB RAM; a NAS with 8–16 GB
  is good. On a Raspberry Pi 3 B+ (1 GB) GateControl shows “too little memory” – you
  can still switch it on, but the second way is better then.
- **Existing AI server in the home network:** If Ollama, LM Studio, vLLM, a llama.cpp
  server or LocalAI already runs on a PC, a gateway in the same home network only
  forwards the questions – to exactly this one address. The server on the PC must
  listen on the network: Ollama with `OLLAMA_HOST=0.0.0.0`, LM Studio with “Serve on
  Local Network”.

**Requirements:**

- Gateway 1.26.0+. If it is older, the row says “Gateway too old – needs 1.26.0”.
  The graphics card, API keys, names/IPv6 and “Test the connection” need gateway
  **1.31.0**+ (before that a hint says so).
- **Synology/Linux** (only “On a gateway”): the current compose file with the service
  “ki”, once. If it is missing, the row “Local AI” and the setup show the button
  “Download docker-compose.yml” – download it, recreate the project
  ([chapter 6](06-updating-a-gateway.md)). The Ollama image is ≈ 3 GB, each model 1–6 GB.
- **Raspberry Pi image:** nothing to do – the image creates the service itself as
  soon as you switch the local AI on.

**Setup:** Settings › Extensions › AI providers › “Set up the local AI”:

1. Choose “On a gateway” or “Existing AI server in the home network”.
2. Choose the gateway. Its RAM, cores and whether it has a graphics card are shown.
   If it has one, **“Use the graphics card”** appears (see below).
3. Choose a model. GateControl says per gateway “recommended”, “fits” or “not
   recommended” (too little memory, or too slow without a graphics card) – you can
   always choose. To start with: **Llama 3.2 3B** (2 GB, fast, good for summaries and
   sorting); on weak hardware **Llama 3.2 1B**; with plenty of memory **Qwen 2.5 7B**
   (better answers, much slower without a graphics card).
   With a graphics card its memory counts: “in graphics memory” means fast; with 12 GB
   or more **Qwen 2.5 14B** is a good choice, with 24 GB **Qwen 2.5 32B**.
   For an AI server in the home network: enter its address, choose the kind (Ollama or
   OpenAI-compatible), the API key if needed, then **“Test the connection”** –
   GateControl lists the server’s models without saving anything. Choose one.
4. “Save”. On a gateway GateControl downloads the model (“Downloading the model: 1.3
   of 2.0 GB”, “Cancel” works any time; a later “Download” resumes).

**Address of the AI server:** with a port, for example

| As | Example |
|---|---|
| private IPv4 address | `http://192.168.1.20:11434` |
| name in the home network | `http://ki-pc.local:11434`, `http://pc.fritz.box:1234` |
| private IPv6 address (fd…/fc…) | `http://[fd00::20]:11434` |
| with `/v1` (OpenAI-compatible) | `http://192.168.1.20:8000/v1` |

The gateway resolves names itself (`.local` via mDNS, otherwise through the router)
and connects **only** to addresses in the home network. If a name points to the
internet, “Test the connection” says “The name does not point into the home
network”. There is no internet server for the local AI – that is what the cloud
providers are for.

**API key:** if the server asks for one (Ollama behind a proxy, vLLM with
`--api-key`, LocalAI, LM Studio or llama.cpp with a key), enter it in “API key”.
GateControl stores it encrypted, afterwards shows only “saved (…abcd)” and gives it
only to the gateway that forwards – never in a log, never in the configuration the
gateways fetch. “Remove the key” deletes it with the next “Save”. With `http://` the
key travels unencrypted through the home network – `https://` is better if the server
can do it.

**HTTPS with a self-signed certificate:** with `https://` an AI server in the home
network nearly always has a certificate it issued to itself. The gateway **always**
checks certificates – instead of switching the check off, you pin the certificate:

1. Enter the address with `https://` and click **“Test the connection”**.
2. GateControl shows “The server identifies itself with its own certificate” with
   the **fingerprint (SHA-256)**, the name and the expiry date. Compare the
   fingerprint with the one the AI server shows.
3. **“Trust this certificate”** – the test runs again, now with this certificate,
   and lists the models.
4. **“Save”.** From now on the gateway connects only with exactly this
   certificate; below the address it says “Pinned certificate”.

When the server renews its certificate, GateControl reports “The server presents
another certificate than the stored one” and the gateway no longer connects until
you agree with “Test the connection” → “Trust the new certificate” → “Save”. If
you changed nothing on the server, compare the fingerprint first. “Remove” lets
the certificate go again; a new address forgets it by itself. If it says “Gateway
update needed”, the gateway cannot pin a certificate yet –
[update the gateway](06-updating-a-gateway.md) first.

**Use the graphics card** (only “On a gateway”, not on the Raspberry Pi): GateControl
finds the gateway’s card (NVIDIA, AMD, Intel), its driver and – once the service “ki”
sees it – its memory. Choose “Use the graphics card”, “Save”, then **download the new
compose file once** and recreate the project (as above); only then does the service
“ki” see the card. Afterwards it says “ready” or “The model runs on the graphics card”.

| Choice | What goes into the compose file | What the host needs |
|---|---|---|
| NVIDIA | the card for the service “ki” | NVIDIA driver 550 or newer **and** the NVIDIA Container Toolkit |
| AMD (ROCm) | Ollama’s ROCm image, `/dev/kfd` and `/dev/dri` | amdgpu driver with ROCm (`/dev/kfd`), x86-64 only |
| Intel (experimental) | `/dev/dri` (Vulkan) | i915 or xe driver |

If something is missing, GateControl says so instead of blocking the choice:
“NVIDIA driver missing”, “NVIDIA Container Toolkit missing” (the service “ki” does
not see the card or does not start), “/dev/kfd is missing (ROCm)”, “download the new
compose file”. Drivers and the toolkit are installed on the host itself (e.g. Linux:
package `nvidia-container-toolkit`, then `nvidia-ctk runtime configure
--runtime=docker` and restart Docker) – GateControl cannot do that for you. Most
Synology models have no usable graphics card.

**What is the local AI for?**

| Setting | What happens |
|---|---|
| For everything | Every request goes to the local AI first. The cloud only answers when the local AI is not reachable (gateway offline, busy, too slow, model missing) or has to understand a picture. |
| Only for private content | Drive documents and mails (the Drive and Mail plugins) go to the local AI – and **never** to the cloud, even when the local AI fails. Everything else as before. |
| Only as a fallback | Everything through the cloud as before; the local AI steps in once the monthly budget is used up. |

“Test: “Summarise this mail”” sends a made-up mail to the local AI and shows the
answer and how long it took. The local AI costs €0 and does not count against the
budget; it is still listed in the log of AI requests (marked “local”).

**In the tab “Features”:** the row “Local AI” in “Devices at home” switches the AI on
this gateway on and off and shows the model, the graphics card (“Graphics card: NVIDIA
GeForce RTX 3060 (12 GB) – ready”) and what it lacks; for an AI server in the home
network the address and whether an API key is set. The bar at the top shows the memory:
green the home network features, blue the model in memory; “tight” means little is
left for more features.

**If something goes wrong:** “Service “ki” missing” → download the compose file
(see above). “not reachable” with an AI server in the home network → is the PC on,
does the server listen on the network, is the port right? “asks for a (different) API
key” → enter or check the key. “The name does not point into the home network” →
enter the IP address or check the name in the router. Graphics card “waits for the
new compose file” → download the compose file and recreate the project. The activity log reports
“Local AI does not answer” at most once an hour.

## Home cache

**What for:** Keeps app updates, files and photos (via the Drive plugin) in the
home network. Apps in the home network then load them at full LAN speed. The
server still decides who may see what.

From GateControl 1.249.0 it also keeps the **previews** (Drive 1.24.0+): the
small pictures of the photo and file lists. At home the lists in the app then
show up at once. Previews are small (mostly under 40 KB) but count against the
maximum size. They belong to the kind of their file (Drive or photos) –
switching “Photos” off switches off their previews as well.

**Requirements:**

- Gateway 1.22.0+.
- A folder for the files:
  - **Synology / Linux:** `gateway-cache` next to the compose file. The compose
    file has to mount it (`${GC_CACHE_DIR:-./gateway-cache}:/cache`) and the
    folder has to exist. Older compose files lack this – see
    [chapter 6](06-updating-a-gateway.md).
  - **Raspberry Pi:** best a USB drive. Put `CACHE_DIR=<folder on the USB drive>`
    into `settings.txt` and restart. Constant writing wears out the SD card.
- Port 8443 in the home network is free.

**Switch on:** Tab “Home cache” → “Switch on home cache”. Under “What is kept”
you choose the kinds (Drive, photos, app updates, vault files), under “Storage”
the maximum size.

**Check:** The state is “on”. If it says “folder not writable”, the folder or
the compose line is missing ([chapter 7](07-faq.md#home-cache-folder-not-writable)).

**In the Android app:**

- **“Available offline” (Drive):** The app keeps a copy of marked files and
  folders on the phone that opens without a connection too. At home it loads
  the copies from the home cache, on the road through the server. When a file
  changes, the copy is renewed. The app's Drive settings have “Storage for
  offline files” (default 2 GB) and “Load offline files on Wi-Fi only”. Vault
  files, folders or a whole vault can be kept offline too: the phone then
  holds only the encrypted content; as always a file opens only after
  unlocking and only in memory – also without a connection. If the device is
  removed from the vault or you sign out, the app deletes these files.
- **App updates:** The directly downloaded app (not the one from Google Play) loads an
  update from the gateway at home. It checks the checksum and the app
  signature before Android offers to install it. If the gateway cannot be
  reached, it loads the update from the internet as before.

## Status page in the home network

Every gateway has a small page of its own in the home network:
`http://<address of the gateway>:8642` (Raspberry Pi image also
`http://<name>.local` – not while “Share with Amazon Alexa” is on: then port 80 belongs to
Phoscon). Before the set-up you enter the server address and the
setup code there ([chapter 3](03-gateway-setup.md#the-setup-page-of-the-gateway)).
Afterwards it only shows the state: which server the gateway is connected to,
the last contact, whether the VPN tunnel is up, the version and the address in
the home network. It takes no input then, and it never shows keys or access
data. It cannot be reached from the internet or through the tunnel.

**Switching it off:** tab “Features” → “System” → “Status page in the home
network” (default: on). Switched off, the gateway closes the port. Two things
stay reachable all the same, otherwise the gateway could not be reached any
more: the set-up (as long as it has no access data) and the code entry after
“Renew access” ([chapter 3.7](03-gateway-setup.md#37-managing-a-gateway)).

On an older gateway the switch is greyed out – it does not know the page yet.
After an update of the gateway it takes effect.

**Check:** open `http://<address of the gateway>:8642` in a browser in the home
network: switched on, the page shows “Connected”; switched off, nothing answers
there.

### Status page in the VPN

On request, the same status page is also available from the VPN, read-only and
over HTTPS: `https://<name of the gateway>.<device area>:8643`, for example
`https://gw-keller.geraete.vpn.example.com:8643`. Default: off.

**Requirements:** gateway version 1.42.0 or later, and the device certificate
for this gateway (Settings › VPN & network › Certificate for the names › pass
on to devices, tick this gateway). The gateway also needs a name in the VPN.

**Switching it on:** tab “Features” → “System” → “Status page in the VPN
(HTTPS)”. Once it runs, the row has the button **Open in the VPN**. It opens
the page in a new tab. You do not sign in there: the button brings a one-time,
short-lived ticket, and your sign-in to GateControl is the login. Without the
button the page only shows a hint. The session ends 30 minutes after the last
request, after 8 hours at the latest, or with “Sign out”.

From the VPN the page only shows the state. Setting up and entering a new code
still only work in the home network. The page in the home network stays as it
is.

Continue with [chapter 6: Updating an existing gateway](06-updating-a-gateway.md).
