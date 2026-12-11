# „Was dieses Gateway kann“: Selbsttest der Heimnetz-Bausteine (Vertrag Gateway ↔ Server)

Status: **Schritt 2 umgesetzt** (Entwurf „Notleitung, DHCP und Haus-Failover“,
Abschnitt 2b „Fähigkeiten statt Gerätetypen“). Jedes Gateway prüft auf seiner
Plattform, welche Bausteine der späteren Schritte dort möglich sind, und meldet
das im Heartbeat. Der Server zeigt es an – **noch keine Einstellungen** für
DHCP, schwebende Adressen oder Routing.

Baut auf dem Selbsttest der Notleitung auf (Schritt 1,
[feature-uplink-failover.md](feature-uplink-failover.md) §6): derselbe Eintrag
`telemetry.platformCheck`, ergänzt um `routing`, `vip`, `dhcp` und den Hinweis
`dhcpServers`.

Handbuch: [Kapitel 8, „Was mein Gateway kann“](handbuch/08-notleitung.md#was-mein-gateway-kann-selbsttest)
(de), [chapter 8](guide/08-backup-line.md#what-my-gateway-can-do-self-test) (en).
Vorab-Prüfung von Hand: [Testprotokoll](testprotokoll-notleitung.md), Schritte 9–13.

Code Server: `src/services/gatewayPlatform.js` (Auswertung, Ansicht,
Übersicht, „Erneut prüfen“), `src/routes/api/gatewayPlatform.js` (Admin-API),
`src/services/gatewayFeatures.js` (`platformCheck.runAt`,
`features.platform_check`), `public/js/gateway-platform*.js` (Karten im Reiter
„Notleitung & DHCP“). Gateway: `gatecontrol-gateway`, `src/platform/`, dort
`docs/platform-check.md`.

## Grundsätze

1. **Nichts dauerhaft ändern.** Prüfregeln, Prüfrouten, Prüfketten und
   Prüfadressen sind sofort wieder weg. Kein Weiterleiten einschalten, keine
   Tabelle anlegen, die bleiben würde, kein Paket, das jemanden stört, keine
   Adresse vergeben. Details: [Sicherheitsgarantien](#4-sicherheitsgarantien).
2. **Jede Probe einzeln abgesichert und abbrechbar** (Zeitgrenze, Abbruch beim
   Beenden, Rückbau vor der Änderung festgelegt) und einzeln abschaltbar
   (`GC_SELFTEST_SKIP`).
3. **Drei Ergebnisse je Baustein:** „geht“, „geht nicht“ (mit Grund und
   Abhilfe), „nicht prüfbar“ (mit Grund). Dazu „noch kein Ergebnis“, solange
   nichts gemeldet ist.
4. **Allgemein für alle Plattformen** (Pi-Image, Linux/Docker, Synology,
   Proxmox LXC/VM, andere). Keine neuen Container-Rechte: Fehlt ein Recht,
   meldet der Selbsttest genau das als Grund. Compose-Datei, Pi-Image und
   Proxmox-Installer bleiben unverändert.
5. **Nie eine Adresse** in Telemetrie, Ansicht, Übersicht oder Protokoll – auch
   nicht die eines gefundenen DHCP-Servers.

## 1. Fähigkeit und Telemetrie (Heartbeat)

```js
telemetry.capabilities: [..., 'failover-uplink', 'platform-check']
telemetry.platformCheck = {
  failoverUplink: { ok, reason, counter },                        // Schritt 1, unverändert
  routing: { ok, reason, hints, backend: 'legacy'|'nft'|null, forward: 'on'|'off_settable'|'off_host'|null, policy },
  vip:     { ok, reason, hints, keepalived, multicast },
  dhcp:    { ok, reason, hints, port67: 'free'|'busy'|null, kea },
  dhcpServers: { ok, reason, hints, method: 'inform', servers: [{ router, vendor }], count },
  address: { ok, reason, hints, mode: 'static'|'dhcp'|'dhcp_client'|'unknown', evidence },   // Schritt 3
}
telemetry.platformCheckRun = { at, durationMs, trigger: 'start'|'manual', handled, running, skipped: [...] }
```

* `ok`: `true` = geht, `false` = geht nicht, `null` = nicht prüfbar. Bei
  `dhcpServers` heißt `ok: true` „geprüft“ (das Ergebnis steht in `servers`).
* **`platform-check`** heißt: Dieses Gateway meldet die neuen Einträge und
  kennt „Erneut prüfen“. Die Fähigkeiten `routing`, `vip`, `dhcp` und `dhcp-ha`
  aus dem Entwurf meldet erst das Gateway, das die jeweilige Funktion auch
  **ausführen** kann (spätere Schritte). Sonst böte ein späterer Server die
  Rolle einem Gateway an, das zwar die Plattform-Voraussetzungen hat, aber die
  Funktion noch nicht. Die späteren Schritte verlangen dann beides: ihre
  Fähigkeit und `platformCheck.<baustein>.ok === true`.
* `handled`: Kennung des zuletzt angenommenen „Erneut prüfen“.

### Gründe (`reason`)

| Baustein | Gründe |
|---|---|
| `failoverUplink` | `no_ip_tool`, `no_permission`, `no_policy_routing`, `no_lan`, `no_tunnel`, `not_tested` |
| `routing` | `no_ip_tool`, `no_permission`, `no_policy_routing`, `no_iptables`, `no_nat`, `no_masquerade`, `nat_not_loaded` (nicht prüfbar), `forward_off` |
| `vip` | `no_lan`, `no_keepalived`, `no_net_raw`, `no_permission`, `no_address`, `no_ip_tool` |
| `dhcp` | `no_lan`, `port_busy`, `no_bind_permission`, `port_error`, `no_broadcast`, `no_net_raw` |
| `address` (Schritt 3) | `dhcp` (Adresse per DHCP), `dhcp_client` (DHCP-Client hält Port 68), `no_lan` |
| `dhcpServers` (alle „nicht prüfbar“) | `no_lan`, `client_port_busy`, `no_bind_permission`, `no_broadcast`, `send_failed` |
| jede Probe | `skipped` (abgeschaltet), `timeout`, `aborted`, `error`, `not_tested` (noch kein Lauf) |

### Hinweise (`hints`)

| Hinweis | Baustein | Bedeutung |
|---|---|---|
| `forward_policy_drop` | routing | Kette FORWARD mit Policy DROP (z. B. Docker); der spätere Schritt trägt eigene Regeln ein |
| `forward_off_settable` | routing | `ip_forward` ist aus, ließe sich aber setzen (nativ, LXC) |
| `forward_unknown` | routing | `ip_forward` nicht lesbar |
| `nat_not_loaded` | routing | MASQUERADE in einer eigenen nft-Prüftabelle geprüft, weil die iptables-nat-Tabelle noch nicht geladen ist |
| `unicast_only` | vip | kein Multicast: keepalived im Unicast-Modus (wie Scan-Egress) |
| `filter_lxc`, `filter_vm` | vip | Filter des Hypervisors (Proxmox-IP-Filter, Spoofing-Schutz) können VRRP sperren – ohne echten Wechsel nicht prüfbar |
| `kea_later` | dhcp | Kea ist noch nicht im Gateway (kommt mit dem DHCP-Schritt) |
| `no_answer`, `several`, `not_router` | dhcpServers | keine Antwort / mehr als ein DHCP-Server / nicht der Heimrouter |
| `own_kea` | dhcp | Port 67 hält der eigene Kea (DHCP-Rolle, Schritt 3) – `port67: 'own'`, `ok: true` |
| `flags_unknown` | address | Merkmale der Adresse nicht lesbar; nur Port 68 geprüft |

Der Server übernimmt nur bekannte Gründe und Hinweise (sonst `other` bzw.
weggelassen), `vendor` als reinen Text (≤ 60 Zeichen).

## 2. Ablauf jeder Probe (Gateway `src/platform/probes.js`)

Alle Adressen stammen aus den Dokumentationsbereichen (RFC 5737) und kommen in
keinem Heimnetz vor: Prüfquelle `192.0.2.253/32`, Prüfziel `198.51.100.253/32`,
Prüfadresse `192.0.2.252/32`. Prüftabelle und -priorität `7399`
(`GC_PROBE_TABLE`, `GC_PROBE_RULE_PRIO`; GateControl nutzt sie sonst nicht).
Befehle ohne Shell (`execFile`), Zeitgrenze 6 s je Befehl, 20 s je Probe.

**Vorher (jeder Lauf):** Reste eines abgebrochenen Laufs entfernen – die
Prüfregel, Prüfroute und Prüfadresse, die nft-Prüftabelle `gc_probe`, die
Prüfkette `GC_PROBE_NAT` (nur wenn es die nat-Tabelle gibt) und die Prüfregel
und -route der Notleitung (Schritt 1). Jeder Befehl darf scheitern („gibt es
nicht“).

### `failoverUplink` (Schritt 1, `src/uplink/platform.js`)

Unverändert: `wg show` (Tunnel), Prüfregel `from 192.0.2.254/32 lookup 7302`
und Prüfroute `unreachable 198.51.100.254/32 table 7302` – jetzt in
`try/finally`, sodass sie auch bei einem Fehler wieder gelöscht werden –,
`iptables -n -L OUTPUT` für den Zähler (mit legacy-iptables lädt das die
filter-Tabelle, wie auf jedem Docker-Host ohnehin; unverändert aus Schritt 1).
Bei „Erneut prüfen“ läuft er mit.

### `routing`

1. `/proc/sys/net/ipv4/ip_forward` **lesen**: `1` → `on`; `0` → mit
   `access(W_OK)` (ohne zu schreiben) `off_settable` oder `off_host`.
2. `ip -4 rule add from 192.0.2.253/32 lookup 7399 priority 7399`, dann
   `ip -4 route add unreachable 198.51.100.253/32 table 7399` → Policy-Routing
   mit eigener Tabelle. Fehler → `no_permission` / `no_policy_routing` /
   `no_ip_tool`.
3. NAT: `iptables -V` (legacy oder nf_tables). **Nur wenn die nat-Tabelle schon
   da ist** (legacy: `/proc/net/ip_tables_names`; nf_tables: `nft list table
   ip nat`): `iptables -t nat -N GC_PROBE_NAT`, `-A GC_PROBE_NAT -s
   192.0.2.253/32 -d 198.51.100.253/32 -j MASQUERADE`. Die Kette wird von keiner
   Kette angesprungen. Sonst bzw. wenn das scheitert: eigene Tabelle `nft add
   table ip gc_probe`, Kette `probe` (ohne Hook), Regel `… masquerade`. Ergebnis
   `backend`.
4. Kette FORWARD **lesen** (legacy nur bei geladener filter-Tabelle, sonst
   `nft list chain ip filter FORWARD`) → Hinweis `forward_policy_drop`.
5. Ergebnis: ohne Backend `no_nat`/`no_masquerade`/`no_iptables` bzw.
   `nat_not_loaded` (nicht prüfbar); `off_host` → `forward_off`.

Rückbau: `-F`/`-X GC_PROBE_NAT`, `nft delete table ip gc_probe`, Route und
Regel löschen.

### `vip`

1. Heimnetz-Schnittstelle nötig (`no_lan`).
2. `keepalived --version` → fehlt: `no_keepalived`.
3. `CapEff` aus `/proc/self/status`: ohne `CAP_NET_RAW` → `no_net_raw` (VRRP
   braucht einen Raw-Socket, gratuitous ARP einen Paket-Socket).
4. `ip -4 addr add 192.0.2.252/32 dev <if> scope host` (wird nie als Absender
   gewählt, keine Route), prüfen mit `ip -4 -o addr show dev <if>`, sofort
   `ip -4 addr del …`.
5. `ip -o link show dev <if>` → Flag `MULTICAST`; dann ein UDP-Socket auf der
   LAN-Adresse, Gruppe `224.0.0.18` (VRRP) beitreten und verlassen. Geht das
   nicht → Hinweis `unicast_only` (kein Fehler).
6. LXC (`/run/systemd/container`) bzw. VM (DMI-Hersteller) → Hinweis
   `filter_lxc`/`filter_vm`.

Es geht **kein VRRP-Paket und kein ARP** ins Netz; keepalived wird nicht
gestartet.

### `dhcp`

1. Heimnetz-Schnittstelle nötig. `kea-dhcp4 -V` → `kea` (sonst Hinweis
   `kea_later`).
2. `/proc/net/udp` und `udp6` **lesen**: lauscht schon jemand auf Port 67 →
   `port_busy` (ohne zu binden).
3. Kurz binden: UDP `0.0.0.0:67`, `SO_BROADCAST`, sofort schließen. Ankommende
   Anfragen werden verworfen, nie beantwortet. `EADDRINUSE` → `port_busy`,
   `EACCES` → `no_bind_permission`.
4. Flag `BROADCAST` der Schnittstelle, `CAP_NET_RAW` (Kea arbeitet mit
   Raw-Sockets) → `no_broadcast` / `no_net_raw`.

### `dhcpServers` – „Wer vergibt heute Adressen?“

1. Heimnetz-Schnittstelle mit Adresse und Netz, MAC aus
   `/sys/class/net/<if>/address`.
2. Ist UDP-Port 68 schon belegt (DHCP-Client des Hosts) → **nicht prüfbar**
   (`client_port_busy`); der Port wird nicht angefasst.
3. UDP `0.0.0.0:68` binden, **ein** `DHCPINFORM` (RFC 2131 §3.4) an die
   Broadcast-Adresse des Heimnetzes: `ciaddr` = eigene LAN-Adresse, `chaddr` =
   eigene MAC, Optionen 53 (INFORM) und 55. Ein DHCP-Server antwortet mit
   `DHCPACK` an `ciaddr`, **vergibt dabei keine Adresse** und legt keine Lease
   an (Windows Server erkennt fremde DHCP-Server auf dieselbe Weise).
4. 3 s auf Antworten warten (`GC_PROBE_INFORM_WAIT_MS`), jede Antwort mit
   Option 53 OFFER/ACK/NAK zählt, unterschieden nach Server-Kennung (Option 54).
   Eigene Adresse wird ignoriert.
5. Je Server: `router` = Server-Kennung ist das Default-Gateway; `vendor` aus
   der MAC (`/proc/net/arp`) und der OUI-Liste des Gateways. **Die Adresse geht
   nicht in die Telemetrie.** Höchstens 4 Einträge, `count` zählt alle.

Läuft nur beim Start und bei „Erneut prüfen“, nie im Takt. Der Wächter gegen
fremde DHCP-Server mit regelmäßiger Prüfung kommt mit dem DHCP-Schritt.

## 3. „Erneut prüfen“

* Admin-API `POST /api/v1/gateways/:id/platform-check/run` → speichert
  `gateway_features.settings.platformCheck.runAt = now` (Aktivität
  `gateway_features_changed`), stößt den Config-Pull an.
* Config-Pull: `features.platform_check = { run: <runAt> }` – **nur**, wenn für
  dieses Gateway schon einmal „Erneut prüfen“ gedrückt wurde; so ändert sich der
  Config-Hash keines anderen Gateways.
* Gateway: neue Kennung ≠ `handled` → merken (`/state/platform-check.json`),
  alle Proben **und** den Selbsttest der Notleitung neu. Läuft schon ein Lauf,
  folgt einer danach.
* Server: `409 not_capable` ohne Fähigkeit `platform-check`; `429 too_soon`
  innerhalb von 10 s nach der letzten Anfrage.
* Die Ansicht zeigt `run.pending`, bis das Gateway die Kennung als `handled`
  meldet und nicht mehr `running` ist.

## 4. Sicherheitsgarantien

| Garantie | Umsetzung |
|---|---|
| Nichts bleibt am Netz | Jede Änderung geht durch `ctx.change()` (Gateway `src/platform/guard.js`): der Rückbau steht fest, **bevor** der Befehl läuft. Nach der Probe – fertig, Fehler, Zeitüberschreitung oder Abbruch – erst abbrechen (keine neuen Befehle), dann laufende Befehle abwarten, Sockets schließen, Rückbau in umgekehrter Reihenfolge. |
| Auch nach einem Absturz | Vor jedem Lauf werden alle Prüfteile entfernt, die es geben könnte (eindeutige Namen, Tabellen und Adressen). |
| Keine bleibenden Tabellen oder Module | Die neuen Proben legen die iptables-nat-Tabelle nie an (auch nicht beim Aufräumen); ohne sie dient eine eigene nft-Tabelle, die samt Verbindungsverfolgung wieder verschwindet. Die filter-Tabelle lesen sie bei legacy nur, wenn es sie gibt. |
| Kein Eingriff in den Betrieb | `ip_forward` nur lesen; Prüfadresse `scope host` und `/32`; Prüfregeln nur für Dokumentationsadressen; die NAT-Prüfkette wird nicht angesprungen; Port 67 nur kurz und ohne Antwort; Port 68 nur, wenn kein DHCP-Client ihn hält. |
| Vergibt keine Adressen | Kein DHCPDISCOVER/REQUEST, nur ein DHCPINFORM; keine Antwort auf Anfragen. |
| Kein Paket, das stört | Kein VRRP, kein ARP; einzig der IGMP-Beitritt zur VRRP-Gruppe und das eine INFORM. |
| Abbrechbar | Zeitgrenze je Probe (20 s); beim Beenden des Gateways (`SIGTERM`) wird die laufende Probe abgebrochen und ihr Rückbau abgewartet (≤ 8 s). |
| Einzeln abschaltbar | `GC_SELFTEST_SKIP=routing,vip,dhcp,dhcpServers` bzw. `all` → „nicht prüfbar“, `skipped`. |
| Keine neuen Rechte | Nur `NET_ADMIN`, `NET_RAW`, `NET_BIND_SERVICE` der vorhandenen Vorlage; fehlt eins, ist das der gemeldete Grund. |

Geprüft wird das mit nachgebauten Befehlen (Gateway
`tests/platform_check.test.js`) und gegen den echten Kernel in einem eigenen
Netz-Namensraum mit iptables-legacy, iptables-nft und ohne nat-Tabelle – mit
einem DHCP-Dienst im Netz und mit Abbruch zu verschiedenen Zeitpunkten
(`tests/live/platform-check-live.js`, CI-Job `platform-check`): Regeln, Routen
aller Tabellen, Adressen, iptables, nft und die geladenen Tabellen sind danach
unverändert.

## 5. Admin-API (Portal, Sitzung + CSRF + Admin)

| Methode | Pfad | Zweck |
|---|---|---|
| GET | `/api/v1/gateways/:id/platform-check` | Ansicht eines Gateways |
| POST | `/api/v1/gateways/:id/platform-check/run` | „Erneut prüfen“ |
| GET | `/api/v1/gateways/platform-check` | Übersicht aller Gateways je Heimnetz |

`PUT /:id/features { platformCheck: { run: true } }` geht auch.

```js
// GET /:id/platform-check → { ok, platform }
platform = {
  capability: 'platform-check', capable, supported, minGateway: '1.55.0',
  gateway: { version, platform: 'rpi'|'synology'|'proxmox'|'linux'|null, runtime },
  checks: {
    failoverUplink: { status: 'ok'|'no'|'untestable'|'unknown', reason, hints, counter },
    routing: { status, reason, hints, backend, forward },
    vip: { status, reason, hints, multicast },
    dhcp: { status, reason, hints, kea, port67 },
  },
  dhcpServers: { status, reason, hints, servers: [{ router, vendor }], count },
  run: { at, durationMs, trigger, running, requestedAt, pending, skipped },
  home: { size },                   // Gateways im Heimnetz (für „braucht ein zweites Gateway“)
}
// GET /platform-check → { ok, overview: { homes: [{ home, gateways: [{ id, name, enabled, online, capable,
//   supported, version, platform, checks: { <baustein>: { status, reason } },
//   dhcpServers: { status, count, foreign }, checkedAt }] }], checks, minGateway } }
```

`platform` (die Plattform für die Abhilfe): Pi-Image aus dem Hardware-Profil,
sonst die im Assistenten gewählte Plattform, sonst `proxmox` bei
`runtime: native`.

## 6. Portal

Reiter **„Notleitung & DHCP“** (`#gw/<id>/lte`, bisher „Notleitung“):

* Karte **„Was dieses Gateway kann“** neben „Notleitung“: je Baustein Symbol
  (✓ – ? ·), Abzeichen („geht“, „geht nicht“, „nicht prüfbar“, „noch kein
  Ergebnis“), womit es geht, Grund, Abhilfe (plattformgenau, sonst allgemein),
  Hinweise. Seit Schritt 4 statt der grauen Zeile der Baustein
  „DHCP-Ausfallschutz“ (Abschnitt 6b). Bei
  „Schwebende Router-Adresse“ mit nur einem Gateway: „braucht ein zweites
  Gateway“. Darunter „Wer vergibt heute Adressen?“, „Zuletzt geprüft … (Dauer
  … s)“, „Der Selbsttest ändert nichts dauerhaft …“, Knopf **„Erneut prüfen“**
  und „Anleitung“.
* Karte **„DHCP und Haus-Failover“**: ausgegraut, Abzeichen „kommt mit einer
  späteren Version“, Knopf „Einrichten …“ deaktiviert. Keine Einstellungen.
* Karte **„Alle Gateways: was sie können“**: je Heimnetz eine Tabelle (dieses
  Heimnetz zuerst) mit Notleitung, Weiterleiten/NAT, Router-Adresse, DHCP,
  fremder DHCP-Server, Zeitpunkt der Prüfung; ältere Gateways „Update nötig“.

## 6a. Schritt 3: feste Adresse

Seit Schritt 3 ([feature-home-dhcp.md](feature-home-dhcp.md)) prüft der
Selbsttest auch, ob das Gateway eine **feste Adresse** hat (`address`, nur
lesen): Flag `dynamic` bzw. endliche `valid_lft` der LAN-Adresse, Port 68
dauerhaft belegt (DHCP-Client), nativ die Netzwerk-Konfiguration. Die Karte
zeigt die Zeile „Feste Adresse im Heimnetz“ mit Abhilfe je Plattform, die
Übersicht eine Spalte „Feste Adresse“. Kea ist jetzt im Image; der Hinweis
`kea_later` erscheint nur noch bei älteren Gateways.

## 6b. Schritt 4: DHCP-Ausfallschutz (`dhcpHa`)

Der in Schritt 2 graue Baustein ist jetzt echt. Gateway (`src/platform/probes.js
dhcpHa`, Fähigkeit `dhcp-ha`, ab Gateway 1.57.0):

```js
telemetry.platformCheck.dhcpHa = {
  ok, reason: null|'no_lan'|'no_hook'|'no_kea'|'service_update'|'hook_broken'|'port_busy'|'clock_skew'|'partner_unreachable'|'partner_tls',
  hints: ['port_untested'|'clock_unknown'|'ha_pending'|'ha_starting'|'service_missing'],
  hook: true|false, port: 'free'|'busy'|'own'|null, partner: 'none'|'ok'|'unreachable'|'tls'|'unknown',
  clock: 'ok'|'skew'|'unknown', clockSkewS, clockSource: 'partner'|'internet'|'cert_error'|null,
}
```

* **Hook vorhanden?** `libdhcp_ha.so` + `libdhcp_lease_cmds.so` im Hook-Ordner,
  dann `kea-dhcp4 -t` mit einer Wegwerf-Konfiguration (lädt die Bibliotheken).
  Der Dienst `dhcp` muss den Hook auch haben (`service_update`: alter Dienst,
  nach dem Update nicht neu erstellt).
* **Port** 8647/TCP auf der LAN-Adresse frei (oder vom eigenen Kea gehalten).
* **Partner erreichbar?** Nur mit Rolle im Ausfallschutz: Herzschlag des Dienstes
  `dhcp` an den Partner (TLS mit Client-Zertifikat).
* **Uhrzeit synchron?** Abweichung zum Partner, sonst zu einer Zeitquelle;
  Grenze 10 s.

Server: `gatewayPlatform.js` nimmt `dhcpHa` in `CHECKS` auf (Felder `hook`,
`port`, `partner`, `clock`, `clockSkewS`, `clockSource`), `view.haCapable` und
`minGatewayHa`. Die Karte zeigt die drei Fragen als eigene Zeilen
(`gpc.ha.*`); ohne `dhcp-ha` „Update nötig (ab 1.57.0)“; ein belegter Port heißt
hier `ha_port_busy` (8647, nicht 67). Die graue Zeile „später“ entfällt.
Wählbar als Partner im Ausfallschutz ist ein Gateway nur mit `dhcpHa.ok` (oder
nur dem Partner als Grund: `partner_unreachable`, `partner_tls`).

## 7. Grenzen dieses Schritts

* Nur Anzeige; Rollen, DHCP, VRRP und Routing kommen in den nächsten Schritten.
* Nicht ohne echten Wechsel prüfbar: ob Firewalls des Hosts oder Hypervisors
  VRRP zwischen zwei Gateways durchlassen und ob Broadcasts vom Switch
  wirklich ankommen. Dafür das [Testprotokoll](testprotokoll-notleitung.md).
* `dhcp` prüft die Voraussetzungen (Port, Rechte, Broadcast), nicht den Start
  von Kea. `dhcpHa` lädt den HA-Hook mit `kea-dhcp4 -t` (seit Schritt 4).
* Nur IPv4.
