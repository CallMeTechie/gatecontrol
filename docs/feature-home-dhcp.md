# Adressvergabe (DHCP) durch GateControl (Vertrag Gateway ↔ Server)

Status: **Schritt 3 „DHCP einfach“ umgesetzt** (Entwurf „Notleitung, DHCP und
Haus-Failover“, Abschnitt 2f und Reihenfolge Punkt 3). Ein Gateway je Heimnetz
vergibt die Adressen mit **ISC Kea DHCPv4**, **ohne Hochverfügbarkeit**.
Standardmäßig aus; eingeschaltet nur über den Assistenten.

Noch **nicht** dabei: DHCP-HA (Kea-Paar, Backup), schwebende Router-Adressen /
Haus-Failover, Lastverteilung.

* Gateway: `gatecontrol-gateway` `src/dhcp/` (`config.js`, `guard.js`,
  `leases.js`, `supervisor.js`, `main.js`, `manager.js`),
  `src/platform/address.js`; dort `docs/dhcp.md`
* Server: `src/services/homeDhcp.js`, `src/routes/api/gatewayDhcp.js`,
  `src/services/gatewayFeatures.js` (`dhcp`), `src/routes/api/gateway.js`
  (`POST /dhcp`), Migration 171, `public/js/gateway-dhcp(-kit).js`
* Handbuch: [Kapitel 9](handbuch/09-adressvergabe-dhcp.md) (de),
  [chapter 9](guide/09-address-assignment-dhcp.md) (en)
* Prüfung von Hand: [Testprotokoll](testprotokoll-notleitung.md), Teil 3

## Grundsätze

1. **Standardmäßig aus, genau ein Gateway je Heimnetz.** Der Server lehnt
   „vorbereiten“ ab, solange ein anderes Gateway desselben Heimnetzes die Rolle
   hat (`409 role_taken`).
2. **Nur mit fester Adresse.** Ein Gateway mit DHCP-bezogener eigener Adresse
   bekommt die Rolle nicht (Server `409 no_static`, Gateway `problem:
   'no_static'`). Ein DHCP-Client auf dem Rechner (Port 68) zählt ebenso.
3. **Nie zwei DHCP-Server.** Kea startet nur, wenn kein anderer DHCP-Server
   antwortet – vor jedem Start, auch nach Absturz und Neustart.
4. **Nichts ohne den Nutzer.** Den Heimrouter schaltet der Nutzer selbst um;
   GateControl spricht nie mit dem Heimrouter.
5. **Keine neuen Rechte im Gateway-Container.** Kea läuft im eigenen Dienst
   `dhcp` mit nur `NET_RAW` und `NET_BIND_SERVICE`.
6. **Adressen nur in der Admin-Ansicht.** Benachrichtigungen nennen keine
   Adressen.

## 1. Einstellungen (Server)

`gateway_features.settings.dhcp` (je Gateway; normalisiert in
`homeDhcp.normalizeSettings`):

```js
{
  stage: 'off' | 'prepare' | 'on',
  rangeStart, rangeEnd,                 // Bereich für neue Geräte
  excludes: [{ start, end }],           // ≤ 16
  leaseKnownH: 72, leaseNewH: 12,       // 1 … 720 Stunden
  dns: 'auto' | 'router' | 'custom', dnsServers: [],   // ≤ 2
  reservations: [{ mac, ip, name, guest }],            // ≤ 512, je MAC und je Adresse eine
  reservationsChecked: false,           // Assistent Schritt 3
  net: { subnet, router, self },        // beim Vorbereiten aus dem Heartbeat übernommen
  gen: 0,                               // +1 bei jeder Änderung, die das Gateway bekommt
  stageAt: 0,
}
```

`finalize()` (in `gatewayFeatures.set`):

| Übergang | Bedingung | Fehler |
|---|---|---|
| `off → prepare` | Fähigkeit `dhcp`; `platformCheck.dhcp.ok`; feste Adresse (`platformCheck.address.ok` bzw. `telemetry.dhcp.address.ok`); Dienst `dhcp` bereit (`telemetry.dhcp.service === 'ready'`); Heimnetz gemeldet (`lan_subnets`, `lan_ip`, `default_gateway_ip`); kein anderes Gateway mit Rolle; Einstellungen gültig | `not_capable`, `platform_no_dhcp`, `no_static`, `no_service`, `no_net`, `role_taken`, `range_required` … |
| `prepare → on` | – | |
| `off → on` | nie | `prepare_first` |
| `on → prepare` | nie | `invalid` |
| `* → off` | immer (Rückfall) | |

Prüfung der Einstellungen gegen das Netz (`problemsOf`): Bereich im Netz,
aufsteigend, weder eigene Adresse noch Router darin (`self_in_range`,
`router_in_range`), Ausnahmen im Netz, Reservierungen im Netz und nicht die
Adresse von Gateway oder Router, DNS-Liste bei `custom`, nach Ausnahmen bleibt
mindestens eine Adresse (`range_empty`).

## 2. `features.dhcp` (Config-Pull)

Nur für das Gateway mit `stage !== 'off'` – kein anderes Gateway ändert seinen
Config-Hash.

```js
features.dhcp = {
  mode: 'prepare' | 'on', gen,
  subnet: '198.51.100.0/24', router: '198.51.100.1', self: '198.51.100.20',
  range: { start, end }, excludes: [{ start, end }],
  leaseKnownS: 259200, leaseNewS: 43200,
  dns: { mode: 'self' | 'router' | 'list', servers: [] },
  reservations: [{ mac, ip, name }],
}
```

`dns`: `auto` → `self` (DNS-Filter dieses Gateways, `homeDns.get(id).enabled`)
oder `router`; nie beides. `custom` → `list`.

Das Gateway prüft alles erneut (`config.js`), dazu: `subnet` und `self` müssen
seinem LAN entsprechen (`net_changed`), `router` seinem Default-Gateway
(`router_changed`).

## 3. Gateway: Dienst `dhcp` und Kea

* Eigener Container (gleiches Image, `node src/dhcp/main.js`), Host-Netz,
  `cap_drop: ALL` + `NET_RAW` + `NET_BIND_SERVICE`, `read_only`,
  `no-new-privileges`, `tmpfs /run/kea`, Volume `dhcp-data` → `/gc-dhcp`
  (bleibt erhalten). Beispiel-compose: Profil `dhcp`; Pi-Image: angelegt per
  `gatecontrol-dhcp.path` auf Wunsch des Gateways. Beim automatischen Update
  nicht neu erstellt.
* Austausch über `/gc-dhcp`: `want.json` + `kea-dhcp4.json` (Gateway) →
  `state.json` (alle 5 s), `leases.json`, `run.json`, `leases/` (Dienst).
* **Kea-Konfiguration:** raw socket auf genau `<if>/<eigene Adresse>`,
  memfile-Leases (`KEA_DHCP_DATA_DIR`), ohne Multi-Threading,
  `match-client-id: false`, `authoritative: false`; Pools = Bereich minus
  Ausnahmen, eigene Adresse, Router, DNS; Option 3 = Heimrouter, Option 6 = DNS;
  Lease-Zeit Standard `leaseNewS`, Klasse `member('KNOWN')` (reserviert)
  `leaseKnownS`; T1/T2 50 % / 87,5 %.
* **Zustände:** `idle`, `invalid`, `no_lan`, `guard_unavailable`, `prepared`,
  `waiting_foreign`, `blocked_foreign`, `starting`, `running`, `failed`,
  `stopping`.
* **Neuer Stand im Betrieb:** `kea-dhcp4 -t`, dann `SIGHUP` (Leases bleiben).
* **Abschalten:** `SIGTERM`, höchstens 5 s, dann `SIGKILL`; Lease-Datei bleibt.
* **Absturz:** Neustart nach 5 s, 30 s, 2 Min., 10 Min. – jedes Mal erst nach
  dem Wächter.

## 4. Schutzmechanismen

| Schutz | Umsetzung |
|---|---|
| Feste Adresse | `src/platform/address.js` (nur lesen): Flag `dynamic` bzw. endliche `valid_lft` der LAN-Adresse → DHCP; Port 68 dauerhaft belegt (zweimal im Abstand von 5 s) → DHCP-Client; nativ `/etc/network/interfaces`, systemd-networkd, NetworkManager, dhcpcd. Ohne feste Adresse keine Rolle (Server und Gateway). Wird die Adresse später dynamisch: Ereignis `no_static`, Kea läuft weiter. |
| Kein zweiter DHCP-Server beim Start | Vor jedem Start: UDP `:68`, DHCPDISCOVER mit Broadcast-Bit, DHCPINFORM an die Broadcast-Adresse, nach 1,5 s ein zweites DISCOVER, 4 s warten; nie REQUEST, keine Lease. Antwortet ein anderer Server: kein Start (`waiting_foreign` bei der Umstellung, sonst `blocked_foreign` + Alarm), Prüfung alle 20 s. Ist Port 68 belegt, startet Kea nie (`guard_unavailable`). |
| Gegenprobe | Im Zustand `prepared` muss der Heimrouter als fremder Server sichtbar sein; sonst warnt der Assistent (der Wächter sähe einen fremden Server nicht). |
| Fremder Server im Betrieb | Wächter alle 30 Min. (`GC_DHCP_WATCH_MIN`): Ereignis `foreign` (kritisch), Kea läuft weiter; `foreign_clear` beendet die Meldung. |
| Genau ein Gateway | Server: `role_taken` beim Vorbereiten. |
| Netz geändert | Gateway: `net_changed` / `router_changed`, schreibt nichts; Dienst: `no_lan`. |
| Gateway nicht erreichbar | Server prüft jede Minute: Rolle `on`, Gateway > 5 Min. offline → „DHCP im Heimnetz ohne Server“, zurück → „wieder normal“. |
| Rechte | Gateway-Container unverändert; Dienst `dhcp` nur `NET_RAW` + `NET_BIND_SERVICE` (Live-Test läuft Kea mit genau diesen Rechten). |

## 5. Telemetrie und Berichte

```js
telemetry.capabilities += 'dhcp'
telemetry.dhcp = { service, mode, gen, applied, problem, state, reason, detail, serviceGen, since, startedAt,
  startedOnce, foreign: { seen, alarm, count, at, checkedAt, servers: [{ ip, router }] }, kea: { version, running },
  leases: { active, sinceStart, at }, address: { ok, mode, reason, evidence, at } }
telemetry.platformCheck.address = { ok, reason: null|'dhcp'|'dhcp_client'|'no_lan', mode, evidence, hints }
```

`POST /api/v1/gateway/dhcp` (Gateway-Token):

```js
{ events: [{ id, kind, at, … }],            // ≤ 50; kind: started, stopped, reconfigured, failed, invalid,
                                            //   foreign, foreign_clear, no_static, refused
  leases?: { at, startedAt, list: [{ ip, mac, hostname, expires, cltt }] } }   // ≤ 1024
→ { ok, accepted, ignored, leases }
```

Ereignisse in `dhcp_events` (jede `uid` einmal, 90 Tage, ≤ 1000 je Gateway),
Leases in `dhcp_leases` (eine Zeile je Gateway).

## 6. Benachrichtigungen (Thema „Netzwerk“)

| Zeile | Typen | Priorität |
|---|---|---|
| `dhcp_alarm` | `dhcp_foreign`, `dhcp_down` (Kea abgestürzt, Gateway nicht erreichbar), `dhcp_ok` (Entwarnung) | kritisch |
| `dhcp_warn` | `dhcp_no_static`, `dhcp_invalid` | hoch |
| `dhcp_state` | `dhcp_started`, `dhcp_stopped` | Info |

Zusammenfassung je Gateway und Art (`dhcp-foreign:<id>`, `dhcp-down:<id>`, …);
Text und Fakten ohne Adressen (`homeDhcp.pushFor`).

## 7. Admin-API (Sitzung + CSRF + Admin)

| Methode | Pfad | Zweck |
|---|---|---|
| GET | `/api/v1/gateways/:id/dhcp` | Ansicht: Einstellungen, Netz, Zustand, Bereitschaft, Pools, Leases, Rolle im Heimnetz |
| GET | `/api/v1/gateways/:id/dhcp/suggest` | Bereich und Reservierungen aus dem Netzwerk-Wächter (Gäste eingeschlossen, wechselnde MACs nicht angehakt) |
| PUT | `/api/v1/gateways/:id/dhcp` | `rangeStart`, `rangeEnd`, `excludes`, `leaseKnownH`, `leaseNewH`, `dns`, `dnsServers`, `reservations`, `reservationsChecked` |
| POST | `/api/v1/gateways/:id/dhcp/prepare` | Assistent Schritt 4 |
| POST | `/api/v1/gateways/:id/dhcp/start` | Schritt 5/6: Heimrouter-DHCP ist aus |
| POST | `/api/v1/gateways/:id/dhcp/stop` | Rückfall „Adressvergabe zurück an den Heimrouter“ |
| GET | `/api/v1/gateways/:id/dhcp/events` | Ereignisse |

Fehler: `400` (Eingabe, Bereich, Reservierung), `404`, `409` (`not_capable`,
`role_taken`, `no_static`, `platform_no_dhcp`, `no_service`, `no_net`,
`prepare_first`). Nur Admins (`requireAdminSession`); kein API-Token.

## 8. Portal

Reiter **„Notleitung & DHCP“** › Karte **„DHCP“** (statt der ausgegrauten
Karte aus Schritt 2):

* Abzeichen (aus, vorbereitet, DHCP läuft, wartet auf den Heimrouter, fremder
  DHCP-Server, gestört); immer sichtbar die **Warnung zur Schwachstelle**
  (ein Gateway, Lease-Zeit).
* Rolle im Heimnetz (welches Gateway vergibt, Link zu den anderen).
* Zustand: Kea, fremder Server, aktive Leases (seit dem Start), Bereich,
  Router, DNS, Lease-Zeiten, Reservierungen, Kea-Version.
* **Assistent** mit 7 Schritten (feste Adresse mit Anleitung je Plattform,
  Bereich mit Vorschlag, Reservierungen aus dem Netzwerk-Wächter, Vorbereiten
  mit Gegenprobe, Heimrouter ausschalten mit Anleitung allgemein, Speedport,
  FRITZ!Box, Übernahme, Kontrolle).
* Einstellungen, Reservierungen, aktive Leases, Ereignisse,
  **„Adressvergabe zurück an den Heimrouter“** (Dialog mit Anleitung).
* „Was dieses Gateway kann“: neuer Baustein **„Feste Adresse im Heimnetz“**;
  „DHCP-Server“ zeigt „läuft“, wenn der eigene Kea den Port hält.

## 9. Grenzen dieses Schritts

* Ein Gateway, keine Reserve: fällt es länger als die Lease-Zeit aus, verlieren
  Geräte ihre Adresse. Rückfall von Hand.
* Nur IPv4; der Heimrouter verteilt IPv6 weiter.
* Proxmox-LXC nativ: noch ohne Dienst `dhcp`.
* Der DNS-Filter beantwortet lokale Namen noch nicht aus den Kea-Leases
  (Entwurf: spätere Stufe).
* Der Dienst `dhcp` folgt dem automatischen Update nicht (gewollt: keine
  Pause der Adressvergabe).
