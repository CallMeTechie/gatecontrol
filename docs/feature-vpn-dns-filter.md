# DNS protection for VPN devices — filter service and `gc.vpnDns`

GateControl filters the DNS of the VPN devices on the server itself (ads,
malicious sites, profiles for groups, people and devices). The technique lives
in the server; the plugin "DNS-Schutz" brings the pages, the licence and the
app views through the plugin API `gc.vpnDns` (docs/plugins.md "DNS
protection"). **Without a plugin that holds `permissions.vpnDns` and may run,
nothing of this is active** — no process, no chain entry, no timer.

```
VPN device ──► dnsmasq (10.8.0.1:53)
                 │  internal names (peers, routes, portal, API host): answered here
                 │  everything else, with the device's address (add-subnet=32,128)
                 ▼
               filter service  127.0.0.1#5354  UDP + TCP      (its own process)
                 │  profile of the device → blocked / SafeSearch / forward
                 ▼
               DoH (Quad9, Cloudflare, own) ── falls back to ──► GC_DNSMASQ_UPSTREAMS
```

## Parts

| Part | Where | What |
|---|---|---|
| Engine | `src/services/vpnDnsFilter/dnsfilter-core/` | The DNS filter engine of the gateways — a **mirrored copy** of `gatecontrol-gateway` `src/dnsfilter-core/` at the tag in `src/services/vpnDnsFilter/VENDORED.md`. Never edited here; the CI compares every file (`scripts/check-vendored-dnsfilter.js`) |
| Filter service | `src/services/vpnDnsFilter/service.js` | Listener on `127.0.0.1#<port>`, decision per device, answer cache, list downloads, counters, control socket |
| Wrapper | `scripts/dnsfilter-wrapper.sh`, `supervisord.conf` `[program:dnsfilter]` | Starts the service while `<dir>/enabled` exists, restarts it when it exits; sleeps otherwise |
| Server side | `src/services/vpnDns.js` | Settings, who gets which profile, suspensions, the service's config file, the DNS chain, counters, events |
| Chain | `src/services/dnsChain.js` (provider `vpnfilter`) | Makes the filter dnsmasq's only upstream once it answers; back to the default upstreams when it stops |
| Plugin API | `vpnDnsCall` in `src/services/plugins/hostApi.js`, `makeVpnDns` in `child/bootstrap.js` | `gc.vpnDns.*`, the hook `vpnDns` |

`<dir>` is `GC_VPNDNS_DIR` (default `<GC_DATA_PATH>/vpn-dns`, i.e. `/data/vpn-dns`):
`config.json` (written atomically by the server), `enabled`, `control.sock`,
`service.pid`, `dns-lists/` (the last good version of every list). The port is
`GC_VPNDNS_PORT` (default 5354).

## Why a process of its own

The server's event loop must never wait for a list to be parsed, and a server
restart must not take the filter down. The server only writes one small file,
asks the service for its status every few seconds and writes counters to
SQLite. Measured (tests/vpn_dns_filter_service.test.js, lists of 273 000
entries): the service answers within 25 ms while it loads the lists, the
asking process's event loop is never held for more than a few milliseconds.

The service is not the server's child: supervisord starts the wrapper, the
wrapper starts the service. After a server restart the chain is claimed again
once the filter has answered a probe; until then dnsmasq uses the default
upstreams `entrypoint.sh` wrote.

## What the service guarantees

1. **UDP and TCP on 127.0.0.1 only.** The asking device comes as EDNS Client
   Subnet `/32` from dnsmasq and is only believed from a loopback sender. It is
   never passed on to the upstream.
2. **The chain's probe** (`. NS` from loopback without ECS) is answered by the
   service itself — it asks "does the filter live", not "does the internet".
3. **Its own answer cache** (with `add-subnet` dnsmasq caches nothing).
4. **TC rule.** dnsmasq 2.91 merges identical UDP queries that are under way
   at the same time and hands one answer to all askers. Whenever the answer
   depends on who asks — the asker is allowed, but another profile with
   devices (or an unfiltered device) would get something else, including
   SafeSearch — the UDP answer is only "truncated" (TC=1); every device
   repeats over TCP, which dnsmasq forwards one by one. A blocked answer goes
   out over UDP as it is. Names that are treated alike for everybody (the
   normal case) never see TC.
5. **Internal names** (everything in `peers.hosts`, the API host) are never
   blocked. dnsmasq answers every record type of them itself: the A record
   from `peers.hosts`, every other type (AAAA, HTTPS/SVCB, MX, …) as an empty
   answer — `internal.servers` next to `peers.hosts` (dnsmasq `servers-file=`,
   `server=/<name>/` + `server=/*.<name>/#`, services/dns.js). Should such a
   question reach the filter all the same, it answers NODATA for every type
   but A — never the public answer of the upstream.
6. **No ECS, a loopback address, a gateway, an unknown address** → never
   filtered.
7. **Fail-open.** An error inside (decision, a profile the engine cannot
   read, a damaged config file) ends in "forwarded unfiltered", never in
   silence. When the process dies or hangs, the chain falls back: probe every
   2 s, timeout 1 s, second try after 0.5 s — at most 4.5 s, measured 1.8 s
   for a killed process (tests/vpn_dns_filter_dnsmasq.test.js).
8. **Limits.** Lists: 64 MB per file, 1.5 million entries per list, 3 million
   in total (8 bytes each); answer cache 10 000 entries / 8 MB; 512 UDP
   queries and 128 TCP connections at a time; query-log queue 5 000 entries
   until the server fetches it; heap limit 192 MB (the wrapper).

Settings change without a restart: the server writes `config.json` and tells
the service (`reload`); the service also checks the file every 2 s.

## Suspending, counters, query log

A suspension ("Unterbrechen": all devices, one device, all devices of a
person; until a time or until switched on again) makes the devices
**unfiltered** — the service treats them like devices without a profile and
lets a timed suspension end by itself. Counters per day and the top blocked
domains are always kept (`vpn_dns_stats_day`). Per device and per query only
while the query log is on (`vpn_dns_peer_day`, `vpn_dns_log`; off by default,
retention 7 days by default, deleted when switched off).

## One page for a while ("Diese Seite eine Stunde erlauben")

`services/vpnDnsPages.js`, table `dns_grants` (migration 203), plugin API
`gc.vpnDns.grant / endGrant / grants / checkPage / recent` (docs/plugins.md).
Needs a plugin with `permissions.vpnDnsPages`; switched off with the setting
`pages.allow`.

- **What.** One domain with everything below it is opened for ONE device until
  a time (at most 36 hours). The rest of the protection stays on. No public
  endings (`com`, `co.uk`, `github.io` — Public Suffix List, package `tldts`),
  at most ten pages per device at a time.
- **Pauses and times stay stronger.** A grant is a step of its own in the
  engine, after both — never an entry of `allow`, which would undo them.
- **Dangerous pages** (`DANGER`: the list `malware`, loaded even when no profile
  uses it). Only an administrator opens one, for a device of their own, for at
  most 15 minutes. Below an opened domain they stay blocked. While the list is
  not loaded nothing can be opened, and opened pages are blocked again.
- **"Immer gesperrt"** only gives way to an administrator.
- **The end** also hangs on the monotonic clock: a clock that is set back does
  not make a grant longer. Answers of a grant live 60 s at most. A grant ends
  when the device gets another person. It survives a restart, not a restore.
- **dnsmasq** merges identical UDP queries of several devices. While any device
  has a grant for a name, every UDP answer for it is only "truncated", the
  blocked one too, so that nobody gets the answer meant for another device.
- **Recently blocked.** The filter service keeps the last 30 names the lists
  blocked per device for ten minutes, in memory only. The host hands them out
  only while the person of that device has a request in flight: no parent, no
  administrator, no background job can read them. They are kept for the person,
  not for the device: whoever gets the device next sees nothing of it. Off with `pages.recent`.
- **Activity log:** person, device and end, never the page. Only a dangerous
  page is named.

Tests: `tests/vpn_dns_pages.test.js`.

### At home without the VPN

`services/homeProof.js` (which device), `services/homePages.js` (grants and
"Um Zuordnung bitten"), tables `home_page_grants` and `home_device_requests`
(migration 207), plugin API `gc.vpnDns.home` (version 6, docs/plugins.md). The
DNS filter at home is the one of the gateway; it gets the grants with the
config pull (`features.dns.grants`, `danger`, `recent`).

- **The device.** Without the VPN GateControl only knows whose token asks. A
  person's own device counts with two things, both needed: the proof of the
  gateway, and an administrator's word that it is theirs (the owner in the
  network watch). What the app says about itself (`X-GC-Local`) opens nothing.
  It is only used to refuse: when the gateway sees another address than the
  device has, another router is in between.
- **The proof.** The server makes a random number for this token, person and home
  network and tells the gateway its SHA-256 through the tunnel (`POST
  /api/home-proof/open`). The gateway listens in the home network for at most a
  minute. The app sends the number there over HTTPS with the fingerprint the
  server named; the gateway looks up the MAC itself and reports it (`POST
  /api/v1/gateway/home-proof`). It counts once, 60 seconds; the proof lasts ten
  minutes, in memory only.
- **"Um Zuordnung bitten".** Nobody, adults included, opens a page on a device that
  is not theirs. They ask, an administrator decides: three requests a day, not
  again the same day after a no. The administrator sees what the gateway has
  seen, what the device only claims, whose it was, and from the real rules which
  profile holds then and which times fall away. The answer carries a digest of
  that; when anything of it changed, it is asked again. What runs on the
  device ends. A router or repeater given to a person means every device behind
  it; the page says so, and louder when name or maker look like one.
- **For somebody else** only administrators and parents for their children of the
  same family, checked by the host as well.
- **Recently blocked:** only for the person proven to be on the device, and nothing
  from before an administrator last decided about it.
- **Needs** the capabilities `dns-grants` and `home-proof`. Every gateway of the home
  network with the filter on has to know `dns-grants`, else the state is
  `gateway_old`.
- **The router.** The gateway refuses a number that came from the MAC of the
  home's router. While that MAC is not in its neighbour table it cannot compare;
  the device still has to be assigned to the person, and the administrator is
  warned about routers and repeaters.

Tests: `tests/home_pages.test.js`; the receiver: gatecontrol-gateway
`tests/home_proof.test.js`.

## Outage

`dnsChain` reports `fallback` / back to `vpnfilter` → activity entries
`vpn_dns_fallback` (warning) / `vpn_dns_restored`, the hook `vpnDns` of the
plugin, the event `vpn_dns` for the admin UI. The dashboard shows a red notice
("DNS-Schutz ausgefallen – Geräte laufen ungefiltert") or an amber one while
the protection is suspended for all devices (`GET
/api/v1/system/dns/protection`, `POST …/resume`).
`POST /api/v1/system/dns/pages` and `DELETE …/:id` open one page for an hour on a
device of the calling administrator (also for Claude Code,
`docs/feature-mcp.md`); never a dangerous or always blocked one.

## Pi-hole (removed in 1.268.0)

The Pi-hole integration is gone; the filter is the only provider of the DNS
chain (`RANK = ['vpnfilter']` in `services/dnsChain.js`).

- **dnsmasq:** `entrypoint.sh` writes the default upstreams at every container
  start; the server refreshes the chain at every start (`dnsChain.refresh()`
  in `server.js`), which takes a Pi-hole chain out of a conf that was not
  written anew — the managed block `gatecontrol-pihole` as well as the form
  older versions baked in at boot (`add-subnet` + the Pi-hole addresses
  without a block). With the protection on, the filter becomes the upstream
  once it has answered a probe, as always. A VPN device is never left without
  name resolution (`tests/pihole_removal_dnsmasq.test.js`, with a real
  dnsmasq).
- **Data:** migration 147 and `services/piholeRemoval.js` (`purge()`, also at
  every start and after a restore) delete the settings `pihole_config` (URLs,
  app passwords), `pihole_blocking_desired`, `portal.widget.pihole` and take
  the scopes `pihole` / `pihole:control` out of the stored API tokens and
  setup codes. A token left without any scope (it only had Pi-hole rights)
  is deleted, with an activity entry `token_deleted` each, and so is an unused
  setup code without any scope (`dropEmptyTokens()`, migration 160 for the
  installations 147 had already cleaned). An installation that had Pi-hole set up gets the activity entry
  `pihole_integration_removed` and a dashboard notice with a link to the
  plugin (or its catalogue entry) until an administrator closes it (`POST
  /api/v1/system/notices/pihole-removed/dismiss`).
- **Licence:** the feature key `pihole_integration` is retired
  (`RETIRED_FEATURES` in `services/license.js`): a licence token that still
  carries it stays valid, the key is not taken over.
- **Apps:** `GET /api/v1/client/permissions` has no `permissions.pihole` /
  `permissions.piholeControl` any more (up to 1.300.0 they were sent as
  `false`; a missing flag is "no" to every app version), and `/api/v1/pihole/*`
  is gone (up to 1.300.0: `410 pihole_removed`; now 404, or 403 for an API
  token, as any unknown address). Android has had no Pi-hole view since 1.106.0,
  the Windows apps never had one.
- **Plugins:** `status().pihole` and `gc.vpnDns.releasePihole()` are gone (up
  to 1.300.0 "not set up" and a call that did nothing); `status().chain` is
  only ever `'filter'` or `'default'`.
- **Web:** `/pihole` leads to the dashboard, `/settings/pihole` to the
  settings start page.

## Home network: shared profiles and "Internet pausieren"

- **Shared profile** (`profile.home = { gateway, profile }`). One source of
  truth: the home's settings (`gateway_dns`, mirrored to every gateway of a
  home network by homeDns). `vpnDns.get()` lays the home's `lists`,
  `safeSearch`, `allow`, `deny`, `schedules`, `users` over the profile
  (`withHome()`); `set()` writes a change through `homeDns.updateProfile()` /
  `createProfile()` in the same transaction as its own row (`writeHomes()`);
  `homeDns.save()` tells `vpnDns.homeChanged()`, which keeps the copy stored
  here up to date (it holds when the home goes away), drops a link whose
  profile is gone and rewrites the filter's config. No sync job, no "who
  changed last". `gc.vpnDns.homes()` lists what can be shared.
- **Pauses** (`homeInternet`, on by default). `home_internet` rows of a person
  become `policy.pauses` / `policy.extensions` of the filter service with the
  keys of the person's devices — the engine knows both from the gateways. The
  service lets a pause win over a suspension (`_effectiveKey`), the firewall
  keeps the rules of paused devices. Known limit: dnsmasq merges identical UDP
  queries that are under way at the same moment — if another device asks the
  very name a paused device asks in the same few milliseconds, the paused one
  can get that answer once (the TC rule looks at profiles, not at a single
  paused device; making every answer "truncated" while somebody is paused
  would send all devices' DNS over TCP for hours).
- "Unterbrechen" of the protection has no counterpart at home and stays what
  it is: VPN devices only, unfiltered.

## Blocking foreign DNS ("Fremden DNS und DoT sperren")

Setting `blockForeignDns`, off by default; `src/services/vpnDnsFirewall.js`.
The server sets its firewall rules with plain `iptables` (entrypoint.sh, the
PostUp lines of `wg0.conf`), and so does this — in two chains of its own, so
that everything it added can be taken away without touching a foreign rule:

```
nat     PREROUTING -i wg0 -p udp|tcp --dport 53  -j GC_VPNDNS_NAT
        GC_VPNDNS_NAT  -d <server VPN address>/32 -j RETURN
                       -s <device>/32 -p udp|tcp --dport 53 -j DNAT --to-destination <server VPN address>:53
filter  FORWARD    -i wg0 -p tcp|udp --dport 853 -j GC_VPNDNS_FWD
        GC_VPNDNS_FWD  -s <device>/32 -p tcp --dport 853 -j REJECT --reject-with tcp-reset
                       -s <device>/32 -p udp --dport 853 -j REJECT --reject-with icmp-port-unreachable
```

- **Who.** One pair of rules per device that is filtered right now
  (`vpnDns.firewallWant()`): state `filtered` and not suspended. Devices with a
  DNS server of their own, excluded devices and gateways are no source of any
  rule; networks behind a gateway have other source addresses; the server's
  own traffic never passes PREROUTING / FORWARD with `-i wg0`.
- **What the device sees.** A query to 8.8.8.8:53 is answered by the server's
  dnsmasq (the answer seems to come from 8.8.8.8), filtered with the device's
  profile. Port 853 is refused immediately, so Android's "Privates DNS" in the
  automatic mode falls back to plain DNS without waiting. A device that
  *requires* DNS over TLS (a fixed provider name) has no name resolution — that
  is what the option means, and what "Unterbrechen" is for.
- **When.** Only while `state` is `filtering`. Fallback, starting, switched
  off, suspended for everybody → no rule and no jump at all: a filter that does
  not filter must not have anybody's DNS rewritten to it. A suspended device
  loses its rules for as long as it is suspended ("as without the protection").
  The server compares the devices with the rules in force every round (5 s) and
  after every change; an unchanged set costs no command.
- **How.** The chains are filled with one `iptables-restore --noflush` (atomic
  per table). The jump in FORWARD must stand before wg-quick's `-i wg0 -j
  ACCEPT`, which is inserted first again whenever WireGuard is restarted — the
  jumps are put back to the top right after `wireguard.restart()` and checked
  once a minute.
- **Cleaning up.** Switching off (setting, protection, plugin disabled or
  removed, licence) removes the jumps and both chains. The container shares
  the host's network, so rules could outlive it: `scripts/vpndns-firewall-clear.sh`
  runs at container start (entrypoint.sh) and when WireGuard is stopped
  (wg-wrapper.sh); a marker file (`<state dir>/firewall.json`) makes a server
  that was killed take its rules away at the next start even when the
  protection is off by then. A server that never used the option runs no
  iptables command.
- **Errors.** iptables missing or refusing → `status().foreignDns.error`, a
  warning in the log, whatever was set half-way is removed, retried with the
  next round. Name resolution is never involved.
- **IPv6.** The VPN hands out IPv4 addresses only; there is nothing to rewrite.
- **Existing connections.** A flow that was rewritten stays rewritten until its
  connection-tracking entry runs out (UDP: at most 2 minutes after the last
  packet); new flows follow the new rules at once.

**Not blocked: DNS over HTTPS.** DoH is HTTPS on port 443 to an ordinary web
server and cannot be told from any other HTTPS by address or port. What exists:
Firefox switches its own DoH off when `use-application-dns.net` does not
resolve — the filter always answers that name with NXDOMAIN. Chrome, Edge and
Android only use DoH automatically when the configured resolver is a known
provider that offers it; behind the server's DNS that is not the case. A DoH
server somebody enters by hand in a browser, a VPN-in-VPN app or a browser
with built-in proxy gets round the filter. Blocking the *names* of the known
DoH providers with a list would be possible (the catalogue of lists has none
today) but does not stop a DoH server reached by address. The option is
therefore called "Umgehung erschweren", not "verhindern".

Tests: `tests/vpn_dns_firewall.test.js` (the exact rules; with a stand-in for
iptables: order of the jumps, refill, cleaning up, errors),
`tests/vpn_dns_firewall_live.test.js` (**real netfilter** in three network
namespaces — devices, server, internet: redirect, refusal, the devices that
are left alone, the server's own traffic, cleaning up; needs root, in the CI
run with `sudo`), `tests/vpn_dns.test.js` (which devices, suspension, outage,
plugin disabled — with the stand-in).

## Raising the engine

1. Change and release the engine in `gatecontrol-gateway`.
2. Set the new tag in `src/services/vpnDnsFilter/VENDORED.md`.
3. `GC_GATEWAY_REPO=<gateway checkout> node scripts/check-vendored-dnsfilter.js --update`
4. Run `tests/vpn_dns*.test.js`.

## Tests

- `tests/vpn_dns_filter_service.test.js` — the service alone: config, TC rule,
  fail-open, limits; as its own process with 273 000 entries (memory, loading).
- `tests/vpn_dns_filter_dnsmasq.test.js` — behind a **real dnsmasq** with the
  chain's conf writer and watch: two devices with different profiles, queries
  at the same time, internal names, suspension, fallback and recovery. Needs
  dnsmasq and the local addresses 198.18.53.2 / .3 (`sudo ip addr add
  198.18.53.2/32 dev lo`); skipped without them unless
  `GC_TEST_DNSMASQ=required` (CI).
- `tests/vpn_dns.test.js` — the server side and `gc.vpnDns` in a real plugin
  process.
