# Adressvergabe (DHCP) durch GateControl (Vertrag Gateway ↔ Server)

Status: **Schritt 3 „DHCP einfach“ umgesetzt** (Entwurf „Notleitung, DHCP und
Haus-Failover“, Abschnitt 2f und Reihenfolge Punkt 3). Ein Gateway je Heimnetz
vergibt die Adressen mit **ISC Kea DHCPv4**, **ohne Hochverfügbarkeit**.
Standardmäßig aus; eingeschaltet nur über den Assistenten.

Seit **Schritt 4** optional mit **Ausfallschutz** (DHCP-HA): primary + standby
(Kea hot-standby), optional ein backup mit Lease-Kopie – siehe
[Abschnitt 10](#10-ausfallschutz-dhcp-ha-schritt-4). Noch **nicht** dabei:
schwebende Router-Adressen / Haus-Failover, Lastverteilung, automatisches
Einspringen des backup.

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

1. **Standardmäßig aus, ein Gateway je Heimnetz vergibt** (mit Ausfallschutz
   dazu ein standby und optional ein backup). Der Server lehnt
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
| `dhcp_alarm` | `dhcp_foreign`, `dhcp_twice` (zwei Gateways eines Heimnetzes vergeben Adressen), `dhcp_down` (Kea abgestürzt, Gateway nicht erreichbar), `dhcp_ok` (Entwarnung) | kritisch |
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

## 10. Ausfallschutz (DHCP-HA, Schritt 4)

Optional, standardmäßig aus; ohne Ausfallschutz ändert sich nichts gegenüber
Schritt 3. Gateway: `src/dhcp/ha.js` (dort `docs/dhcp.md` „Ausfallschutz“).

### 10.1 Rollen und Einstellungen

Die Rollen hängen am **primary** (dem Gateway mit `stage: 'on'`):

```js
gateway_features.settings.dhcp.ha = {
  standby: { id, self },        // Gateway-ID und seine feste LAN-Adresse (beim Zuweisen aus dem Heartbeat)
  backup: { id, self } | null,  // nur mit standby
  port: 8647, at,               // Zeitpunkt der letzten Rollenänderung
  swappedAt,                    // letzter Rollentausch („backup einspringen lassen“)
}
```

`PUT /api/v1/gateways/:id/dhcp/ha { standby, backup }` (am primary; `null/null`
schaltet aus) → `homeDhcp.finalize` → `buildHa`:

| Prüfung | Fehler |
|---|---|
| primary vergibt (`stage: 'on'`) | `409 ha_needs_on` |
| primary: Fähigkeit `dhcp-ha`, `platformCheck.dhcpHa` bestanden | `409 ha_not_capable`, `ha_platform` |
| backup nur mit standby, beide verschieden, nicht der primary | `400 ha_backup_needs_standby`, `ha_same` |
| Partner im selben Heimnetz | `409 ha_not_in_home` |
| Partner: `dhcp-ha`, Selbsttest `dhcpHa` (ok oder nur `partner_*`), feste Adresse, Dienst `dhcp` bereit, Heimnetz gemeldet | `ha_not_capable`, `ha_platform`, `no_static`, `no_service`, `no_net` |
| gleiches Netz **und** gleicher Heimrouter | `409 ha_other_net` |
| Adresse des Partners nicht im Bereich, nicht reserviert | `409 ha_self_in_range`, `ha_self_reserved` |
| Partner hat keine eigene DHCP-Rolle | `409 role_taken` |
| Partner ändern oder streichen, während der primary nicht erreichbar ist: Der Partner vergibt dann die Adressen und hörte sofort auf | `409 ha_first_offline` |

### Zwei Gateways vergeben Adressen

Beim Einschalten wird noch einmal geprüft, ob ein anderes Gateway des Heimnetzes die
Adressvergabe hat (`409 role_taken`). Waren beide schon an, bevor sie in ein Heimnetz kamen,
sagen es beide Gateways im Reiter „Notleitung & DHCP“ (`twice()`), und es gibt eine
Mitteilung (`dhcp_twice`). Von selbst schaltet GateControl nichts aus. Partner des
Ausfallschutzes sind nicht gemeint.

Entwarnung gibt es erst, wenn alle bis auf eines selbst gemeldet haben, dass Kea dort steht
(`stoppedSince()`: nur die Auskunft des Dienstes zählt, nicht der Auftrag an das Gateway), oder das verbliebene danach nachgesehen hat und niemanden mehr findet. Ausschalten
allein reicht nicht: Ein Gateway, das nicht erreichbar, deaktiviert oder gelöscht ist, macht
weiter. Kommt ein drittes dazu, bleibt es bei einer Mitteilung (`details.twice`).

### Der Partner wird erstes Gateway

`POST /api/v1/gateways/:id/dhcp/ha/take-over { leave? }` → `homeDhcp.takeOver`: Bereich, feste
Adressen und Leases bleiben, der standby wird primary.

* **Erstes Gateway offline:** Der Reiter „Notleitung & DHCP“ bietet es an. Offline allein reicht
  nicht, denn vielleicht erreicht nur der Server es nicht. Der Partner muss selbst melden, dass er
  die Adressen vergibt (`partner-down`, `serving`), sonst `409 ha_partner_waits`. Kommt das alte
  zurück, ist es standby.
* **Vor dem Löschen** (`leave: true`): Der Löschen-Dialog fragt, wer es danach macht. Das alte
  Gateway scheidet aus, ein backup wird standby. Ist es online, müssen beide abgeglichen sein
  (`hot-standby`), und gelöscht wird erst, wenn es gemeldet hat, dass es aufgehört hat
  (`dhcpRuns` in `GET /peers/:id/delete-impact`). Sonst vergäbe es nach dem Löschen weiter Adressen.
  Außerdem muss der Partner selbst melden, dass er vergibt (`dhcpBy`). Klappt eines davon in zwei
  Minuten nicht, wird nicht gelöscht; der Partner bleibt erstes Gateway.
* **Nie zwei gleichzeitig** (`hold`, `heldPayload()`): Das alte Gateway kann jederzeit mit seinen
  alten Einstellungen zurückkommen oder noch laufen. Bis es gemeldet hat, dass es aufgehört hat
  (Ereignis `stopped` oder die Auskunft seines Dienstes, dass Kea steht, `stoppedSince()`), bekommt der neue primary seine bisherige
  Rolle weiter: standby des alten, mit Lease-Abgleich. Er vergibt also nur, solange das alte
  schweigt. Das alte bekommt `off` oder `pending`. Danach (`release()`, auch nach dem Löschen)
  gelten die neuen Rollen. Meldet es sich nie, bleibt es dabei; Änderungen am Bereich kommen
  trotzdem an.

### Abgehängtes Gateway

Ein deaktiviertes oder gelöschtes Gateway bekommt keine neuen Einstellungen und
arbeitet mit den letzten weiter, solange das Gerät läuft: Es vergibt weiter
Adressen. Der Dialog sagt das vorher, dazu je eine Zeile zu WLAN-Wächter,
Haus-Failover und Werbefilter, wenn sie dort an sind
(`src/services/gatewayGoesOn.js`, auch für `peers.switch` von Claude Code). Nach dem
Löschen steht „Prüfe, wer im Heimnetz Adressen vergibt“ in der Problemliste, wenn
ein anderes Gateway im Heimnetz bleibt und der Heimrouter es nicht schon tut.
Der Eintrag endet, wenn ein Gateway dort Adressen vergibt, wenn ein Selbsttest danach
den Heimrouter findet, mit „Erledigt“ (steht im Aktivitätsprotokoll) oder nach einer Woche.

### Nicht doppelt vergeben

Feste Adressen anderer Gateways und die Adresse des eingeschalteten Haus-Failovers
werden nicht ein zweites Mal vergeben: `409 gateway_in_range`, `house_in_range`
(Ausnahmen zählen), `reservation_gateway`, `reservation_house`. Verglichen wird,
was vorher und nachher wirklich vergeben wird (`pools()`): Nur was neu hineinkommt,
wird abgelehnt, auch wenn bisher ein eigener DNS-Server den Platz freihielt. Ein Gateway, das
seine Adresse selbst per DHCP bekommt, darf im Bereich liegen und für sich
reserviert sein.

Ein schon eingetragener Partner bleibt bei vorübergehenden Gründen
(`no_service`, `ha_platform`) eingetragen. Rückfall (`stage: 'off'`) löscht
`ha`. Jede Änderung der Rollen erhöht `gen`.

### 10.2 `features.dhcp` für jedes Mitglied

`homeDhcp.configPayload`: der primary wie in Schritt 3, **standby und backup**
mit denselben Einstellungen (Bereich, Ausnahmen, Reservierungen,
Lease-Zeiten, DNS) und ihrer eigenen `self`, dazu:

```js
features.dhcp.ha = {
  role: 'primary' | 'standby' | 'backup', port: 8647,
  pending,                                // siehe unten
  peers: [{ name: 'gc-<id>', ip, role, cert: '<PEM>' | null }],   // öffentliche Zertifikate aus dhcp_ha_certs
}
```

* **DNS `auto` mit Ausfallschutz:** die DNS-Filter **beider** aktiven Partner
  (die einen laufen haben), sonst der Heimrouter – nie gemischt.
* **`pending`:** solange ein Zertifikat fehlt – und für standby/backup, solange
  der primary nicht mit dem HA-Hook läuft (`telemetry.dhcp.ha.active` oder sein
  letztes `ha_state`-Ereignis). Der primary vergibt pending weiter allein (ohne
  Hook), standby/backup halten Kea aus. So kann ein standby nie allein vergeben,
  weil er den primary noch nicht findet (Kea: `waiting` → `partner-down`).
* Ein neues Zertifikat und jedes `ha_state` des primary schicken den anderen
  Mitgliedern „Config geändert“; Rollenänderungen alle alten und neuen
  (`afterSet`).

### 10.3 Zertifikate und Sicherheit des Abgleichs

* Jedes Gateway erzeugt sein Schlüsselpaar selbst (EC P-256, IP-Adresse im
  Zertifikat, Server- **und** Client-Zweck); der **private Schlüssel verlässt
  das Gateway nie**.
* `POST /api/v1/gateway/dhcp { ha: { cert } }` (Gateway-Token): genau ein
  PEM-Zertifikat ≤ 4 KB; ein Schlüssel wird abgelehnt (`400`). Gespeichert in
  `dhcp_ha_certs` (Migration 172; `peer_id`, `cert`, `sha256`); Antwort
  `ha: { certSha256 }`.
* Der Server verteilt nur die öffentlichen Zertifikate der Partner – damit
  entscheidet er, **wem** vertraut wird. Geheime Zugangsdaten gibt es keine.
* Kea: HA+MT mit eigenem Listener auf `https://<LAN-Adresse>:8647/`,
  `require-client-certs: true` (gegenseitiges TLS gegen die Vertrauensliste),
  `restrict-commands: true` (nur Befehle des Abgleichs). Kea 2.4/2.6 kennt am
  Listener **keine Basic-Auth**; der Control-Agent mit Basic-Auth würde alle
  Befehle (auch `config-set`, `shutdown`) öffnen – deshalb nicht.
* Live geprüft (Gateway-CI `dhcp-ha`): ohne Client-Zertifikat und mit fremdem
  Zertifikat abgelehnt; mit Partner-Zertifikat nur `ha-heartbeat`, `config-get`
  abgelehnt.
* Nie Zertifikate, Schlüssel oder Adressen in Telemetrie, Protokoll oder
  Benachrichtigungen.

### 10.4 Kea-Konfiguration (Gateway)

`hot-standby`, `heartbeat-delay` 10 s, `max-response-delay` 30 s,
**`max-unacked-clients: 0`** (übernimmt nach 30 s Stille, ohne auf wartende
Geräte zu warten – im ruhigen Heimnetz kämen sonst nie genug zusammen),
`max-ack-delay` 5 s, `sync-timeout` 60 s, `wait-backup-ack: false`,
`auto-failover` nur für die aktiven. Multi-Threading 2 Threads (Voraussetzung
des Listeners). Pools auf allen Partnern gleich (die Adressen **aller** Partner
sind ausgenommen). Steuer-Socket `/run/kea/ctl/kea4.sock` (0750) für
`status-get`.

### 10.5 Zustände und Telemetrie

```js
telemetry.capabilities += 'dhcp-ha'
telemetry.dhcp.ha = { role, pending, why, hook, certSha256, active, state, since, serving,
  partner: { role, state, inTouch, interrupted, age, unackedLeft },
  beat: { reachable, ok, error, state, skewS, rttMs, at }, syncAt, split, trouble }
```

| Kea-Zustand | Bedeutung | Portal |
|---|---|---|
| `waiting` | gestartet, sucht den Partner | „sucht den Partner“ |
| `syncing` | holt die Leases (Partner pausiert ≤ 60 s) | „gleicht ab“ |
| `ready` | abgeglichen | „abgeglichen, gleich bereit“ |
| `hot-standby` | Normalbetrieb | primary „antwortet“, standby „bereit, bekommt jede Lease“ |
| `partner-down` | Partner seit 30 s still, vergibt allein | „vergibt allein (partner-down)“ |
| `backup` | Lease-Kopie | „Lease-Kopie“ |
| `terminated` | HA beendet (meist Uhrzeit) | „Abgleich beendet (Neustart nötig)“ |

`why` (pending): `cert_unknown`, `peer_cert`, `no_hook`, `no_volume`, `server`,
`service_update` (Dienst `dhcp` aus altem Image).

### 10.6 Ereignisse und Benachrichtigungen (Thema „Netzwerk“)

Neue Ereignisse in `POST /dhcp`: `ha_state { state, prev, role, partner }`,
`ha_trouble { reason: tls|clock|terminated }`, `ha_ok`, `ha_split`,
`ha_split_clear`; `reconfigured { restart: true }` bei neuer HA-Form.

| Zeile `dhcp_ha` (hoch) | Auslöser |
|---|---|
| `dhcp_ha_takeover` „Adressvergabe übernommen“ | `ha_state partner-down` nach `hot-standby`/`ready`/`syncing` (nicht beim Start des primary aus `waiting`) |
| `dhcp_ha_back` „Partner wieder da“ (Entwarnung) | `ha_state hot-standby` nach `partner-down` |
| `dhcp_ha_trouble` „Abgleich gestört“ | `ha_trouble`, `ha_split`, Server-Takt: beide online, einer meldet den Partner 2 Min. unerreichbar/`partner-down` (`channel`) |
| `dhcp_ha_ok` (Entwarnung) | `ha_ok`, `ha_split_clear`, Kanal wieder frei |
| `dhcp_ha_backup` „Backup vergibt die Adressen“ | Rollentausch |

„DHCP im Heimnetz ohne Server“ (`dhcp_down`) kommt mit Ausfallschutz erst, wenn
**primary und standby** länger als 5 Min. weg sind. Texte nennen Gateway-Namen,
nie Adressen.

### 10.7 backup einspringen lassen

`POST /api/v1/gateways/:id/dhcp/ha/activate-backup` (am primary): nur wenn
primary **und** standby offline sind, beide seit ≥ 2 Min., und der backup online
ist (`409 ha_partners_online`, `ha_too_soon`, `ha_backup_offline`,
`ha_no_backup`). Dann Rollentausch: backup → primary (übernimmt die
Einstellungen mit seiner `self`), alter primary → standby (`stage: 'off'`),
alter standby → backup (`gatewayFeatures.writeDhcp`, protokolliert). Kommen die
alten zurück, gleichen sie ab; ein alter Stand startet nicht (der Wächter sieht
den neuen primary als fremden Server, bis der neue Stand da ist). Automatisches
Einspringen: später.

### 10.8 Ansicht und Portal

`GET …/dhcp` liefert `ha`: Rolle dieses Gateways, primary, Mitglieder (Zustand,
online, bedient, Partner, Herzschlag mit Zeitabweichung, Zeitpunkt des
Abgleichs, Leases, Zertifikat bekannt), Kandidaten mit Gründen, Abgleich
(`ok|syncing|pending|partner_down|broken|unknown`, Zeitpunkt, letzter Kontakt,
Zeitabweichung), `protected` (beide hot-standby und online), wer gerade
antwortet, backup-Knopf (`canActivate`, Grund).

Karte „DHCP“ › Abschnitt **„Ausfallschutz“**: Rollen wählen (nicht wählbare
Gateways mit Grund), Tabelle der Partner, Abgleich, Meldungen („Adressvergabe
übernommen von …“, „Abgleich gestört“), Knopf „Backup jetzt einspringen lassen“,
Partner ändern, ausschalten. Die **Warnung zur Schwachstelle** wird zu „Ausfallschutz
aktiv“, solange beide laufen, und kommt als „Nur noch ein Gateway vergibt“
zurück, sobald einer fehlt. Auf standby/backup: „Standby für …“ mit Link.

### 10.9 Grenzen

* Kein automatisches Einspringen des backup, keine schwebende Router-Adresse,
  keine Lastverteilung (load-balancing).
* Ein backup holt beim Start keine alten Leases (nur neue Aktualisierungen);
  Reservierungen hat er über die Einstellungen.
* Der Dienst `dhcp` folgt dem Auto-Update nicht: nach dem Update einmal
  `docker compose up -d dhcp` je Partner (sonst `service_update`).
* Proxmox-LXC nativ: weiterhin ohne Dienst `dhcp`.
