# Notleitung (Ersatz-Internet über LTE/5G): Vertrag Gateway ↔ Server

Status: **Schritt 1 umgesetzt** – die Notleitung der Gateways (1…n, ohne
Geräte-Adapter). Nicht in Schritt 1: DHCP, schwebende Adressen/VRRP für
Hausgeräte, Haus-Failover, Lastverteilung, Router-Adapter, SMS. Gemeinsame
Grundlage für diese Schritte: die Fähigkeiten-Meldung mit Selbsttest
(`capabilities` + `telemetry.platformCheck`).

Handbuch: [Kapitel 8](handbuch/08-notleitung.md) (de),
[chapter 8](guide/08-backup-line.md) (en). Plattform-Prüfung vorab:
[Testprotokoll](testprotokoll-notleitung.md).

Code Server: `src/services/uplinkFailover.js` (Einstellungen, Bericht,
Meldungen, Protokoll, Ansicht, Abzeichen), `src/routes/api/gatewayUplink.js`
(Admin-API), `src/routes/api/gateway.js` (`POST /uplink`, `GET /uplink/test`),
`src/services/notify/hub.js` (Abschnitt „Notleitung“), `src/services/wlanGuard.js`
(`onLineLoss`, Hochstufen), `public/js/gateway-uplink*.js` (Reiter
„Notleitung“). Gateway: `gatecontrol-gateway`, `src/uplink/` und dort
`docs/uplink-failover.md`.

## Grundsätze

1. **Standardmäßig aus.** Ohne `features.uplink` im Config-Pull rührt das
   Gateway nichts an (keine Adresse, keine Regel, kein Zähler). Bestehende
   Installationen ändern sich durch das Update nicht.
2. **Allgemein:** 1…n Gateways, Pi-Image, Linux mit Docker, Synology,
   Proxmox; jeder LTE-/5G-Router mit LAN-Anschluss. Kein Gerätetyp, kein
   Hersteller.
3. **Fähigkeiten statt Gerätetypen:** Das Gateway meldet `failover-uplink` nur,
   wenn sein Selbsttest zeigt, dass es auf dieser Plattform geht. Sonst steht der
   Grund in `telemetry.platformCheck.failoverUplink.reason`; das Portal zeigt ihn.
4. **Keine neuen Container-Rechte:** `NET_ADMIN` (Tunnel) reicht – `ip addr`,
   `ip rule`, `ip route`, `iptables`. Compose-Datei und Pi-Image unverändert.
5. **Adressen nur in den Einstellungen:** Die Adresse des Ersatzrouters und die
   eigene zweite Adresse gibt der Admin ein (bzw. vergibt der Server). Sie stehen
   im Config-Pull und in den Eingabefeldern des Reiters – nie in Telemetrie,
   Status, Listen, Mitteilungen, Aktivitätsprotokoll oder Ereignisprotokoll.

## 1. Server → Gateway: `features.uplink` im Config-Pull

Nur vorhanden, solange die Notleitung **dieses** Gateways an ist (so ändert sich
der Config-Hash anderer Gateways nicht). Teil des Config-Hashes (wie alle
`features`).

```js
features.uplink = {
  enabled: true,
  router: '192.0.2.1',      // Ersatzrouter (Admin-Eingabe)
  address: '192.0.2.254',   // eigene zweite Adresse (automatisch: höchste freie im Netz, oder Admin-Eingabe)
  prefix: 24,               // 16 … 30
  testIntervalMin: 30,      // 5 … 1440
  limitMb: 500,             // Monat, 0 = ohne Limit
  test: 0,                  // neue Kennung (Epoch ms) = „Jetzt testen“
}
```

Gespeichert in `gateway_features.settings.uplink`:
`{ enabled, router, prefix, address, addressAuto, testIntervalMin, limitMb, testAt }`.

* **Automatische Adresse:** die höchste freie Host-Adresse im Netz des
  Ersatzrouters (Router-Adresse und die Adressen aller anderen Gateways mit
  Router im selben Netz ausgenommen), höchstens 64 Schritte nach unten. Sie
  bleibt beim Speichern erhalten, solange sie passt.
* **Einschalten** verlangt die Fähigkeit `failover-uplink` (409 `not_capable`
  mit dem Grund des Selbsttests) und eine Router-Adresse (400 `router_required`).
* Eine eingegebene eigene Adresse muss im Netz des Routers liegen, darf nicht
  die des Routers sein (400 `invalid`) und nicht von einem anderen Gateway
  genutzt werden (409 `address_taken`).
* Das Gateway prüft alles erneut (`src/uplink/config.js`); unpassende Werte →
  aus, `telemetry.uplink.problem = 'bad_address'`.

## 2. Routing-Regeln auf dem Gateway

Alles mit `ip`/`iptables`, ohne Shell, jede Adresse geprüft. Tabelle und
Prioritäten über `GC_UPLINK_TABLE` (Standard 7302) und `GC_UPLINK_RULE_PRIO`
(Standard 7300) änderbar.

| Was | Wann | Befehl (sinngemäß) |
|---|---|---|
| zweite Adresse | eingeschaltet | `ip -4 addr add <address>/<prefix> dev <LAN-Schnittstelle>` (die Schnittstelle des Heimnetzes, `lanSubnets()` primary) |
| Tabelle | eingeschaltet | `ip -4 route replace <netz>/<prefix> dev <if> src <address> table 7302`, `ip -4 route replace default via <router> dev <if> src <address> table 7302` |
| Quellregel | eingeschaltet | `ip -4 rule add from <address>/32 lookup 7302 priority 7302` – Testläufe mit dieser Absenderadresse gehen über den Ersatzrouter |
| Server-Regeln | nur im Notbetrieb | je Server-Adresse und WireGuard-Endpunkt: `ip -4 rule add to <ip>/32 lookup 7302 priority 7301` |
| Festnetz-Prüfung | nur im Notbetrieb | `ip -4 rule add from <LAN-Adresse>/32 to <ip>/32 lookup main priority 7300` – die Prüfung des Festnetz-Wegs bleibt auf dem Festnetz |
| WireGuard neu binden | bei jedem Wechsel | `wg set gatecontrol0 listen-port <port>` (gleicher Port) – wireguard-go und der Kernel-Treiber vergessen die gemerkte Absenderadresse |
| Zähler | eingeschaltet, mit iptables | Ketten `GC_UPLINK_IN`/`GC_UPLINK_OUT` (filter), angesprungen aus `INPUT -d <address>` / `OUTPUT -s <address>`, je eine `RETURN`-Zeile |
| Sperre bei Limit | Notbetrieb + Limit erreicht | `GC_UPLINK_OUT: -d <endpunkt> -p udp --dport <port> -j DROP` |

* Die **Main-Tabelle bleibt unberührt** (Default-Route, `/proc/net/route`,
  `defaultGatewayIp()`): das übrige Heimnetz und alle anderen Ziele laufen wie
  bisher.
* Die zweite Adresse **zählt nicht als LAN** (`discovery/lanInterfaces.excludeAddresses`):
  kein Scan, keine Meldung als `lan_subnets`/`lan_ip`.
* **Namensauflösung:** Server- und Endpunkt-Adressen werden im Normalbetrieb
  aufgelöst und gemerkt (`src/uplink/pin.js`, alle 10 Min. neu, nur IPv4). Im
  Notbetrieb liefert `dns.lookup` für diese Namen die gemerkten Adressen (der
  Namensdienst des Heimrouters fällt oft mit aus); sonst nur als Rückfall, wenn
  die Auflösung scheitert.
* **Aufräumen:** Ausschalten entfernt Regeln der drei Prioritäten, leert die
  Tabelle, löscht die Adresse und die Zähler. Die zuletzt gesetzten Werte liegen
  in `/state/uplink.json`, damit auch nach einem Neustart im ausgeschalteten
  Zustand aufgeräumt wird.
* **Im Notbetrieb pausiert** (`pin.metered()`): Speedtest (inetq), Abgleich des
  Zwischenspeichers, Abruf von Druckaufträgen. Heartbeat, Alarme, Berichte und
  Config-Pull laufen.

## 3. Zustandsautomat (`src/uplink/machine.js`)

Takt 10 s. Prüfung „Festnetz“: TCP-Verbindung zum Server (Port der
`serverUrl`) mit der LAN-Adresse als Quelle. Gegenprobe: dieselbe Verbindung mit
der zweiten Adresse als Quelle.

```text
            Festnetz ok                      Festnetz 3 Min. ohne Unterbrechung ok
           ┌──────────┐                     und < 4 Wechsel in der letzten Stunde
           │          ▼                    ┌──────────────────────────────────────┐
        ┌──┴───────────────┐  3 × weg +    │                                      │
        │     standby      │  Gegenprobe ok│                                      │
        │ (Festnetz)       ├──────────────►│           failover                   │
        │                  │               │  (Weg zum Server über Ersatzrouter)  │
        └──┬───────────────┘◄──────────────┤                                      │
           │ 3 × weg +                      └──┬───────────────────────────────────┘
           │ Gegenprobe weg                    │ ≥ 4 Wechsel in der Stunde:
           ▼                                   ▼ bleiben, einmal `unstable`
       `both_down` (einmal je Ausfall,
        kein Umschalten: es liegt am Server)
```

| Wert | Bedeutung |
|---|---|
| `FAIL_COUNT = 3` | Fehlschläge in Folge (≈ 30 s) bis zur Gegenprobe |
| `STABLE_MS = 3 Min.` | Festnetz ohne Unterbrechung bis zum Zurückschalten (Hysterese) |
| `MAX_SWITCHES_PER_HOUR = 4` | Wechsel (hin und zurück zählen je einmal); das Zurückschalten wartet, der Weg zur Ersatzleitung nie |
| `BACKUP_FAIL_COUNT = 3` | im Notbetrieb: Gegenprobe 3 × weg → `backup_down` (`reason: 'lost'`) |

**Ursache** beim Umschalten: Ping zum Heimrouter (Default-Gateway) → antwortet
`isp`, sonst `router`; ohne Default-Gateway `unknown`.

**Neustart im Notbetrieb:** Zustand, Beginn, Ursache und Wechsel der letzten
Stunde liegen in `/state/uplink.json`; das Gateway setzt die Regeln wieder und
meldet beim Zurückschalten wie gewohnt `restored`.

**Testlauf** (nur im Normalbetrieb): beim Einschalten versetzt (zufällig
innerhalb eines Intervalls), dann alle `testIntervalMin`. 1. Router antwortet
(`ping -I <address> <router>`, sonst TCP 80/443/53). 2. TLS-Abruf
`GET /api/v1/gateway/uplink/test` mit der zweiten Adresse als Quelle
(≤ 200 Byte Antwort). Zwei Fehlschläge in Folge → `backup_down`
(`reason: 'router' | 'server'`), danach erster Erfolg → `backup_up`. Ist das
Limit erreicht, ruhen die Testläufe bis zum Monatswechsel. „Jetzt testen“
(neue `test`-Kennung) läuft sofort und meldet `test`; im Notbetrieb wird statt
des Tests der Zustand der laufenden Gegenprobe gemeldet (`active: true`).

## 4. Datenzähler und Limit (`src/uplink/volume.js`)

* **iptables** (Standard): Bytes der beiden Ketten (alles mit der zweiten Adresse
  als Quelle oder Ziel – im Notbetrieb also der ganze Weg zum Server, im
  Normalbetrieb die Testläufe). Differenzen werden angerechnet, ein kleinerer
  Stand gilt als Neubeginn.
* **Rückfall ohne iptables** (`counter: 'wireguard'`): im Notbetrieb die
  WireGuard-Zähler (`wg show … transfer`), Testläufe mit 8 KB geschätzt. Die
  Sperre bei Limit geht dann nur, wenn der Endpunkt eine eigene Adresse hat
  (seine Regel entfällt).
* Tag und Monat nach Ortszeit des Gateways. `limitMb = 0`: ohne Limit.
* Ab 80 %: einmal je Monat `volume` mit `level: 'warn'`. Ab 100 %: einmal
  `level: 'exhausted'`; im Notbetrieb wird WireGuard über die Ersatzleitung
  gesperrt. **Heartbeat und Alarme (HTTPS) laufen weiter.** Ein höheres Limit hebt
  die Sperre sofort auf.

## 5. Gateway → Server: `POST /api/v1/gateway/uplink`

Gateway-Token als Bearer. Body `{ events: [...] }`, höchstens 50 Ereignisse,
32 KB. Antwort `200 { ok, accepted, ignored }`; `400` nur bei kaputtem Body.
Einzelne fehlerhafte oder unbekannte Ereignisse zählen als `ignored`. Das Gateway
puffert nicht Zugestelltes in `/state/uplink.json` (bis 300) und schickt es
später; **jede `id` wirkt nur einmal**. Auf `400`/`404` (Server ohne
Notleitung) verwirft das Gateway die Ereignisse.

Gemeinsame Felder: `id` (`[A-Za-z0-9._:-]{1,64}`), `kind`, `at` (Epoch ms;
mehr als 5 Min. in der Zukunft → jetzt).

| `kind` | Felder | Bedeutung | Meldung |
|---|---|---|---|
| `failover` | `cause: 'router'│'isp'│'unknown'`, `lostAt` | umgeschaltet; `lostAt` = erster Fehlschlag | „Internet ausgefallen – Notleitung aktiv“ (erstes Gateway des Heimnetzes; weitere aktualisieren sie) |
| `restored` | `since`, `lostAt`, `stableSince`, `durationMs`, `bytes`, `unstable` | zurückgeschaltet; `bytes` = Verbrauch im Notbetrieb | „Internet wieder normal“ (still), sobald kein Gateway des Heimnetzes mehr auf der Notleitung ist |
| `both_down` | `lostAt` | Server auf beiden Wegen weg, kein Umschalten | – (Protokoll) |
| `backup_down` | `reason: 'router'│'server'│'lost'│'error'` | 2 Tests in Folge bzw. 3 Gegenproben im Notbetrieb | „Notleitung ausgefallen“ |
| `backup_up` | – | wieder ok | Entwarnung (still) |
| `unstable` | `switches` | ≥ 4 Wechsel in der Stunde, bleibt auf der Notleitung | „Leitung instabil“ |
| `volume` | `level: 'warn'│'exhausted'`, `bytes`, `limitBytes` | 80 % / 100 % des Monatslimits | „80 % des Datenvolumens“ / „Datenlimit erreicht“ |
| `test` | `ok`, `reason`, `ms`, `active` | Ergebnis von „Jetzt testen“ | – (Protokoll) |

`GET /api/v1/gateway/uplink/test` → `200 { ok: true, t }` (Gateway-Token,
`Cache-Control: no-store`), absichtlich winzig (Mobilfunk-Volumen).

## 6. Telemetrie und Fähigkeiten (Heartbeat)

```js
telemetry.capabilities: [..., 'failover-uplink']   // nur mit bestandenem Selbsttest
telemetry.platformCheck: {
  failoverUplink: { ok: true, reason: null, counter: 'iptables' | 'wireguard' },
  // reason: 'no_ip_tool' | 'no_permission' | 'no_policy_routing' | 'no_lan' | 'no_tunnel' | 'not_tested'
}
telemetry.uplink: {                                   // nie eine Adresse
  enabled, state: 'off' | 'unsupported' | 'error' | 'standby' | 'failover',
  active: 'lan' | 'backup', since, lostAt, cause, unstable, switchesHour,
  backup: { state: 'ok' | 'down' | 'failing' | 'unknown', reason, lastTestAt, lastTestOk, lastTestMs, nextTestAt },
  bytes: { gwToday, gwMonth }, limitBytes, exhausted, counter, testIntervalMin, testHandled, pending, problem,
}
```

`platformCheck` ist die gemeinsame Grundlage der späteren Schritte. Schritt 2
ergänzt `routing`, `vip`, `dhcp` und den Hinweis `dhcpServers` samt „Erneut
prüfen“ (Fähigkeit `platform-check`): [feature-platform-check.md](feature-platform-check.md).
Der Server übernimmt nur bekannte Werte (`statusOf`, `platformOf`).

**Selbsttest** (beim Start, ohne Wirkung auf das Netz): `wg show` (Tunnel da?),
Prüfregel `from 192.0.2.254/32 lookup 7302` und Prüfroute
`unreachable 198.51.100.254/32 table 7302` anlegen und sofort löschen
(Dokumentationsbereiche, nie in Gebrauch), Schnittstelle des Heimnetzes,
`iptables -n -L OUTPUT` für den Zähler. Gründe aus der Fehlermeldung:
`ENOENT` → `no_ip_tool`, `Operation not permitted` → `no_permission`,
`not supported` → `no_policy_routing`.

## 7. Meldungen (Benachrichtigungszentrale)

Thema **`network`** (nur Admins), Katalog-Gruppe `network`:

| `event_id` | Typen | Standard | `collapse_key` |
|---|---|---|---|
| `uplink_state` | `uplink_failover`, Entwarnung `uplink_restored` | `high`, Entwarnung `silent` | `uplink:<Heimnetz>` (kleinste Gateway-ID des Heimnetzes) |
| `uplink_backup` | `uplink_backup_down`, Entwarnung `uplink_backup_up`, `uplink_unstable`, `uplink_volume` | `normal` | `uplink-backup:<id>`, `uplink-unstable:<id>`, `uplink-volume:<id>` |

* Titel, Text und `facts` (≤ 6) baut `uplinkFailover.pushFor` in der Sprache
  des Servers – **ohne Adressen**. Beispiel „Internet ausgefallen – Notleitung
  aktiv“: „Zuhause: Das Festnetz ist seit 14:01 weg. 3 Gateways laufen über die
  Notleitung, Alarme kommen weiter an.“, Fakten Ursache, Gateways (n von m),
  Volumen, Festnetz weg seit.
* Aktionen: „Details“ (App-Route `gateways`), „Im Portal öffnen“
  (`/gateways#gw/<id>/lte`), „Gesehen“.
* Schaltet ein weiteres Gateway desselben Heimnetzes um, wird die gezeigte
  Mitteilung ersetzt (`hub.updateOpen`, gleiche `id`, neue `seq`, kein neuer Ton,
  keine E-Mail).
* „Internet wieder normal“ erst, wenn das letzte Gateway des Heimnetzes zurück
  ist: Dauer ab dem ersten Umschalten des Vorfalls, Volumen aller Gateways.

## 8. Hochstufen im Hausalarm (Entwurf, Frage „Hochstufen im Hausalarm“)

„Festnetz weg (Router oder Link) **und** ein Hausalarm-Ereignis innerhalb von
± 2 Min. ergeben ‚hoch‘. Ursache Anbieter allein stuft nicht hoch.“

* Das Gateway unterscheidet `router` (Heimrouter antwortet nicht: Strom, Kabel,
  Router) und `isp` (Router antwortet). Nur `router` stuft hoch. Einen Ausfall
  der Leitung hinter einem antwortenden Router (z. B. getrennte Leitung vor dem
  Haus) kann das Gateway ohne Router-Adapter nicht von einer Anbieter-Störung
  unterscheiden; er zählt deshalb wie `isp`.
* `failover` mit `cause: 'router'` → `wlanGuard.onLineLoss`: ein laufender
  Alarm „mittel“ (Geräte weg) des WLAN-Wächters im Heimnetz, der innerhalb von
  ± 2 Min. um `lostAt` begann, wird „hoch“ (`wlan_attack`, critical).
* Ein neuer Alarm „mittel“ (`outage`) prüft umgekehrt `lineLossNear`: ein
  `failover` mit `router` innerhalb von ± 2 Min. → gleich „hoch“.
* Mitteilung: „Alarm: Internet weg und WLAN gestört“ – „Die Festnetzleitung ist
  um 02:13 ausgefallen, kurz danach waren 2 von 4 Geräten nicht erreichbar.
  Diese Meldung kam über die Notleitung.“ Fakten: Stufe „hoch (hochgestuft)“,
  Geräte weg „2 von 4“, Festnetz. `data.wlan` trägt zusätzlich
  `line: { lost_at, cause }`; `kind` bleibt `outage`, `level` ist `high`.
* Plugins (`permissions.homeAlarm`): Übergang `raised` mit `kind: 'line'`.

## 9. Admin-API (Portal, Sitzung + CSRF + Admin)

| Methode | Pfad | Zweck |
|---|---|---|
| GET | `/api/v1/gateways/:id/uplink` | Einstellungen (einzige Stelle mit Adressen), Status, Selbsttest, Heimnetz |
| PUT | `/api/v1/gateways/:id/uplink` | `{ enabled?, router?, prefix?, address?, testIntervalMin?, limitMb? }` (`address: ''` = automatisch) |
| POST | `/api/v1/gateways/:id/uplink/test` | „Jetzt testen“ |
| GET | `/api/v1/gateways/:id/uplink/events?before=<id>&limit=50` | Ereignisprotokoll |

`PUT /:id/features { uplink: {...} }` geht auch. `GET /api/v1/gateways` trägt je
Gateway `uplink`: `null` (aus) oder `{ state: 'backup'│'ready'│'down'│'unknown'│'unsupported', home, lostAt?, since?, unstable?, exhausted? }`.

### Portal

* Reiter **„Notleitung & DHCP“** (`#gw/<id>/lte`, bis Schritt 2 „Notleitung“) direkt nach „Internet“: Hinweis
  „Festnetz weg – Notleitung aktiv“ mit Weg (Gateway → Ersatzrouter → Server),
  Karte „Notleitung“ (Schalter „Ersatzleitung verwenden“, Zustand, Ersatzrouter,
  Geräte-Adapter „keiner (nur Wegprüfung)“, letzter Test, Volumen mit Balken,
  „Jetzt testen“), Karte „Was dieses Gateway kann“ (Selbsttest mit Grund, ab Schritt 2 alle Bausteine:
  [feature-platform-check.md](feature-platform-check.md)),
  Karte „Einstellungen“ mit Kurzhilfe je Feld und Verweis aufs Handbuch, Karte
  „Heimnetz“ (ab 2 Gateways), Grenzen, Ereignisprotokoll.
* Abzeichen in Gateway-Liste und Kopf der Detailseite: **„Notleitung bereit“**
  (grün), **„über LTE“** (gelb, Punkt), „Notleitung gestört“ (rot), „Notleitung:
  noch kein Test“ (grau), „Notleitung: nicht möglich“.
* Über der Gateway-Liste je Heimnetz im Notbetrieb ein Streifen „Internet
  ausgefallen · Festnetz weg seit … · Notleitung aktiv seit … · n Gateways über
  LTE“.

## 10. Protokoll und Aufbewahrung

`uplink_events` (Migration 169): 90 Tage, höchstens 1000 Zeilen je Gateway (beim
Bericht und alle 6 Std.). Gespeichert werden Art, Zeit, Ursache, Zähler und
Dauer – keine Adressen.

## 11. Sicherheit

* Alle Eingaben vom Server werden auf dem Gateway erneut geprüft; Befehle laufen
  ohne Shell mit geprüften Argumenten (`src/uplink/net.js`).
* Die Regeln betreffen nur Ziele, die das Gateway selbst kennt (Server-Adressen,
  WireGuard-Endpunkt) und die eigene zweite Adresse. Kein Weiterleiten, kein NAT,
  kein `ip_forward`.
* Der Ersatzrouter bekommt keine Zugangsdaten; GateControl spricht nicht mit
  seiner Oberfläche.
* Die zweite Adresse ist im Heimnetz sichtbar; Dienste des Gateways, die auf
  allen Adressen lauschen (DNS-Filter, MQTT), sind auch dort erreichbar – wie auf
  der LAN-Adresse. Admin-Passwort des Ersatzrouters ändern (Handbuch).
* Mitteilungen gehen nur an Admins (Thema `network`); Hausalarm-Meldungen
  (`alarm`) tragen keine Adressen.

## 12. Haus-Failover (Schritt 5)

Das Haus-Failover ([feature-house-failover.md](feature-house-failover.md)) nutzt
die Notleitung jedes Gateways, das die schwebende Router-Adresse halten soll:
ohne eingeschaltete Notleitung ist ein Gateway nicht wählbar (`no_uplink`).
Seine Ereignisse `house_role`, `house_path`, `house_volume` kommen mit diesem
Bericht (`POST /api/v1/gateway/uplink`), landen als Zeilen in `uplink_events`
(Ereignisprotokoll des Reiters) und werden an `homeFailover.onEvent`
weitergegeben. `telemetry.uplink.bytes` trägt zusätzlich `devToday`/`devMonth`
(Topf „Geräte“). Das Limit der Notleitung gilt weiter nur für den Verkehr der
Gateways; die Geräte haben eigene Grenzen.

