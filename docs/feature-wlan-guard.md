# WLAN-Wächter (Hausalarm): Vertrag Gateway ↔ Server ↔ App

Status: **Stufe 1 und Stufe 2 umgesetzt** (Ausfall-Wächter im Gateway-Prozess;
Funk-Sensor `wlanwache` als eigener Dienst am Pi mit USB-WLAN-Stick, Gateway-Seite:
`docs/wlanguard.md` „Stufe 2“; Server, Portal). Die Android-App baut auf diesem
Vertrag auf.

Code: `src/services/wlanGuard.js` (Einstellungen, Bericht, Korrelation,
Protokoll), `src/services/notify/hub.js` (Abschnitt „Hausalarm“: Ersetzen,
Hochstufen, Entwarnung), `src/routes/api/gatewayWlan.js` (Admin-API),
`public/js/gateway-wlan*.js` (Reiter „WLAN-Wächter“). Gateway-Seite:
`gatecontrol-gateway`, `src/wlanguard/` und dort `docs/wlanguard.md`.

## Begriffe

| Begriff | Bedeutung |
|---|---|
| Wächter-Gateway | das eine Gateway eines Heimnetzes (`homeNetwork.homeMap()`), auf dem der Ausfall-Wächter läuft. Einschalten auf einem Gateway schaltet ihn auf den anderen des Heimnetzes aus. |
| Stufe 1 | Ausfall-Wächter, Fähigkeit `wlanguard` |
| Stufe 2 | Funk-Sensor `wlanwache`, Fähigkeit `wlanguard-sensor` (nur Pi mit USB-WLAN-Stick) |
| Alarm „mittel“ | eine Stufe allein schlägt an → Zeile `wlan_outage`, Standard-Priorität `high` |
| Alarm „hoch“ | Funk-Häufung **und** ≥ 1 überwachtes Gerät weg, ± 2 Min. → Zeile `wlan_attack`, Standard-Priorität `critical` |

## 1. Server → Gateway: Config-Pull `features.wlanguard`

Nur vorhanden, solange der Wächter **oder der Funk-Sensor** auf diesem Gateway an
ist (fehlt es: aus; so ändert sich der Config-Hash anderer Gateways nicht). Läuft
hier nur der Funk-Sensor (Wächter auf der NAS), ist `enabled: false` und `watch`
leer.

```js
features.wlanguard = {
  enabled: true,
  watch: {
    devices: [                       // ≤ 16, MAC klein mit ':'
      { mac: 'aa:bb:cc:00:00:11', tolerance: 'auto', learnUntil: 1765400000000 },
      { mac: 'aa:bb:cc:00:00:13', tolerance: 'long', learnUntil: 1765400000000 },
    ],
    minDown: 2,                      // 1 … Zahl der Geräte („alle“ ist schon aufgelöst)
    intervalSec: 15,
    sensorGateway: null,             // oder { mac: 'aa:bb:cc:00:00:20' }: den Pi mit dem Funk-Sensor mitprüfen
  },
  sensor: {                          // Stufe 2, nur am Gateway mit dem Stick; aus: { enabled: false }
    enabled: true,
    iface: 'auto',
    bssids: ['aa:bb:cc:00:00:01'],   // gewählte Netze (+ beim Suchlauf gefundene BSSIDs mit gewähltem Namen und Band); [] = automatisch
    channel: 'follow',               // oder fester Kanal
    sensitivity: 'medium',           // low | medium | high
    stations: ['aa:bb:cc:00:00:11'], // überwachte Geräte des Wächters im Heimnetz (nur für die Suche nach den eigenen Netzen)
    scan: 1765400000000,             // neue Kennung = „Neu suchen“, 0 = keine
    restart: 0,                      // neue Kennung = „Sensor neu starten“
  },
}
```

Gespeichert in `gateway_features.settings.wlanguard.sensor` des Gateways mit dem
Stick: `{ enabled, bssids, nets: [{ ssid, band }], channel, sensitivity, scanAt,
restartAt }` (`nets`: Auswahl nach Name und Band).

* `tolerance`: `normal` = weg nach 3 Prüfungen ohne Antwort (≈ 45 s), `long` =
  6 Prüfungen (≈ 90 s), `auto` = `long`, sobald das Gerät in der Lernphase
  mindestens 2 Aussetzer hatte, sonst `normal`.
* `learnUntil`: Ende der Lernphase (7 Tage ab dem ersten Überwachen, Epoch ms).
  Aussetzer = mindestens eine Prüfung ohne Antwort, danach wieder Antwort.
* `sensorGateway`: der Server sucht ein anderes Gateway des Heimnetzes mit der
  Fähigkeit `wlanguard-sensor` und findet dessen MAC über `telemetry.lan_ip` in
  den Geräten des Netzwerk-Wächters des Wächter-Gateways.
* Der Router (Default-Gateway) wird immer mitgeprüft, ohne in der Liste zu stehen.
* Gäste: Ein Gerät, das im Netzwerk-Wächter als „Gast (Besuch)“ eingeordnet ist
  (`netwatch_devices.guest`), steht in `GET …/wlan` mit `guest: true` hinter den
  Geräten des Haushalts und ist nicht angehakt – es wird nicht vorgeschlagen.
  Von Hand anhaken bleibt möglich; dann wird es wie jedes andere überwacht.

## 2. Gateway → Server: `POST /api/v1/gateway/wlanguard`

Gateway-Token als Bearer. Body `{ events: [...] }`, höchstens 100 Ereignisse,
64 KB. Antwort `200 { ok, accepted, ignored }`; `400` nur bei kaputtem Body
(kein Array, zu viele). Einzelne fehlerhafte oder unbekannte Ereignisse zählen
als `ignored` (vorwärtskompatibel). Das Gateway puffert, was nicht ankam, und
schickt es später erneut; **jede `id` wirkt nur einmal** (der Server legt keine
zweite Zeile an und schickt keinen zweiten Push).

Gemeinsame Felder: `id` (`[A-Za-z0-9._:-]{1,64}`, eindeutig je Gateway),
`kind`, `at` (Epoch ms; Zukunft > 5 Min. wird auf jetzt gesetzt).

| `kind` | Felder | Bedeutung |
|---|---|---|
| `device_down` | `mac`, `tolerance?` | ein überwachtes Gerät ist weg (nach seiner Toleranz) |
| `device_up` | `mac` | es antwortet wieder |
| `outage` | `down: [mac]`, `routerDown`, `startedAt` | ≥ `minDown` Geräte innerhalb von 60 s weg (Beginn); danach bei jeder Änderung der Liste erneut, auch mit `down: []` |
| `clear` | `startedAt` | nach einem `outage`: alle Geräte ≥ 60 s wieder erreichbar |
| `sensor_down` | `source: 'watch'│'watchdog'`, `mac?`, `reason?` | Stufe 1 auf der NAS: der Sensor-Pi antwortet 3 Prüfungen lang nicht (`watch`). Stufe 2: der Watchdog gibt nach 3 Neustarts auf (`watchdog`, `reason` z. B. `unplugged`) |
| `sensor_up` | `source` | der Sensor ist wieder da |
| `deauth` (Stufe 2) | `bssid`, `channel`, `frames`, `broadcast`, `rssi`, `beaconRssi`, `reason`, `spoofed`, `windowSec` | Häufung von Deauth/Disassoc gegen eine eigene BSSID (Schwelle der Empfindlichkeit überschritten) |
| `channel` (Stufe 2) | `from`, `to` | der Sensor ist dem Kanal des Access Points gefolgt |

Zustand für das Portal: `telemetry.features.wlanguard` im Heartbeat:

```js
{ enabled, running, lastRunAt, lastOkAt, lastError, intervalSec, watched, down, pending,
  router: { up: true|false|null },
  devices: [{ mac, state: 'up'|'down'|'unknown', since, misses, dropouts, learning, tolerance: 'normal'|'long' }],
  sensorGateway: { mac, state } | null,
  sensor: { state: 'running'|'off'|'down'|'unsuitable', phase, chip: 'MT7601U', bands: '2.4'|'5'|'2.4+5',
            monitor: true|false, driver: 'kernel'|'external', driverName, iface, since, lastSeen, restarts, reason,
            channel, follow, bssids /* Anzahl */, auto, scanning, scannedAt, scan, flooding, deauthHour,
            sensitivity, threshold: { frames, broadcast, windowSec },
            networks: [{ bssid, ssid, band, channel, rssi, devices, own }] /* nur eigene Netze, ≤ 16 */ } | null }   // Stufe 2
```

Fähigkeit `wlanguard-sensor`: solange ein USB-WLAN-Stick erkannt oder der Sensor
eingeschaltet ist. Der Server leitet daraus die Sensor-Varianten des Portals ab
(`wlanGuard.sensorOf`): `none` („kein Stick“, Hinweis mit Empfehlung MT7601U),
`unsuitable` (Stick ohne Monitor-Modus), `off` (Stick da, Sensor aus), `down`
(„ausgefallen“, rot; auch bei offenem `sensor_down`), `ready` (bereit). Die BSSIDs
der `networks` bleiben im Server: das Portal zeigt die Netze nur nach Name und
Band (`key = <band>|<ssid>`, verborgenes Netz `<band>|#<kanal>`).

## 3. Korrelation im Server

Je Wächter-Gateway höchstens ein laufender Vorfall `attack`
(`collapse_key = wlan:<peerId des Wächter-Gateways>`) und je Gateway ein
Vorfall `sensor` (`wlan:<peerId>:sensor`). Tabellen `wlan_incidents` und
`wlan_events` (Migration 167).

| Lage | Stufe | Zeile / Typ | Titel |
|---|---|---|---|
| `outage`, kein `deauth` im Heimnetz ± 2 Min. | mittel | `wlan_outage` / `wlan_outage` | „Mehrere Geräte nicht erreichbar“, mit `routerDown` „Stromausfall oder Router?“ |
| `deauth`, kein Gerät weg | mittel | `wlan_outage` / `wlan_deauth` | „Deauth-Angriff, Geräte noch verbunden“ |
| `deauth` und ≥ 1 Gerät weg (`device_down` oder `outage`) ± 2 Min. | hoch | `wlan_attack` / `wlan_attack` | „WLAN-Angriff erkannt“ |
| `sensor_down` | mittel | `wlan_outage` / `wlan_sensor_down` | „Funk-Sensor nicht erreichbar“ bzw. „… ausgefallen“ |
| `device_down` unter `minDown` | – | nur Protokoll (`kind device`, Info) | – |

* **Hochstufen** „mittel“ → „hoch“: Die Mitteilung „mittel“ wird zurückgezogen
  (`event: revoke`), eine neue „hoch“ klingelt einmal.
* **Nachführen**: Ändern sich die Zahlen eines laufenden Alarms, wird dieselbe
  Mitteilung (gleiche `id`, neue `seq`) höchstens alle 60 s ersetzt — ohne
  Aktivitäts-Eintrag und ohne E-Mail. Die App zeigt sie ohne erneuten Ton
  (`setOnlyAlertOnce`).
* **Entwarnung**: `clear` vom Gateway und 2 Min. kein `deauth` im Heimnetz
  (sonst wartet der Server, Minutentakt). Dann `wlan_clear`: offene Alarme
  zurückziehen, danach eine Mitteilung nach `recovery` der Regel des Alarms
  (Standard `silent`, Priorität `info`). `sensor_up` → `wlan_sensor_up` genauso.
* **Gesehen**: Aktion `ack` in der App (`POST /api/v1/client/push/ack`
  `{ state: 'read', action: 'ack' }`) oder Knopf im Portal markiert den Vorfall.
* **Internet weg**: keine eigene Meldung. Der bestehende Alarm „Gateway
  offline“ (`gateway_state`) trägt bei Gateways mit Wächter den Fakt
  „WLAN-Wächter: kann nicht melden …“.

## 4. Server → App (Push)

Kernthema **`alarm`** („Hausalarm“) in `CORE_TOPICS`, nicht nur für Admins,
nie in einen Chat umgeleitet. Katalog-Gruppe `alarm`, Zeilen:

| `event_id` | Typen (`activity_log`) | Standard |
|---|---|---|
| `wlan_attack` | `wlan_attack` | `critical` (geht durch Ruhezeiten, `critical_bypass`) |
| `wlan_outage` | `wlan_outage`, `wlan_deauth`, `wlan_sensor_down`, Entwarnung `wlan_clear`, `wlan_sensor_up` | `high` |

Empfänger: Regel, Standard alle Admins; weitere Personen/Gruppen per Regel.

Mitteilung (Felder wie jede Mitteilung des Streams `/api/v1/client/push`):

```js
{
  event_id: 'wlan_attack',           // oder 'wlan_outage'
  topic: 'alarm',
  priority: 'critical',              // Regel; Entwarnung: 'info' + silent: true
  collapse_key: 'wlan:12',           // Funk-Sensor: 'wlan:12:sensor'
  title: 'WLAN-Angriff erkannt',
  body: 'Gateway Zuhause: Deauth-Flut auf Kanal 6. Kamera Einfahrt und Kamera Garten nicht erreichbar.',
  data: {
    route: 'gateways',
    facts: [                         // ≤ 6, Sprache des Servers
      { label: 'Stufe', value: 'Funk-Sensor + Ausfall-Wächter' },
      { label: 'Kanal', value: '6' },
      { label: 'Trennungs-Frames', value: '412 in 10 s' },
      { label: 'Signalstärke', value: '-71 dBm, vermutlich gefälscht' },
      { label: 'Geräte weg', value: '2 von 4' },
      { label: 'Beginn', value: '09.12.26, 02:14:07' },
    ],
    actions: [                       // „hoch“: ohne mute_1h; Entwarnung: keine
      { id: 'details', type: 'open_app_route', target: 'gateways', label: 'Details' },
      { id: 'portal', type: 'open_portal', target: '/gateways#gw/12/wlan', label: 'Im Portal öffnen' },
      { id: 'ack', type: 'ack', label: 'Gesehen' },
      // nur „mittel“: { id: 'mute_1h', type: 'mute_1h', label: '1 h stumm' }
    ],
    wlan: {                          // für die Detailansicht der App
      v: 1,
      incident_id: 7,
      level: 'high',                 // 'high' | 'medium' | 'clear'
      kind: 'attack',                // 'attack' | 'outage' | 'deauth' | 'sensor'
      state: 'active',               // 'active' | 'ended'
      gateway_id: 12, gateway: 'Gateway Zuhause',
      started_at: '2026-12-09T01:14:07.000Z', ended_at: null,
      cause: 'deauth',               // 'deauth' | 'router_or_power' | 'wifi_or_ap' | null
      watched: 4, down: 2,
      devices: [{ name: 'Kamera Einfahrt', state: 'down' }, { name: 'Kamera Hof', state: 'up' }],  // state: down | back | up
      radio: { channel: 6, frames: 412, broadcast: 380, rssi: -71, beacon_rssi: -48, spoofed: true, window_s: 10 },  // nur mit Funk-Befund
    },
  },
}
```

Regeln für die App:

* **Kanal**: `data.wlan.level === 'high'` (bzw. `priority === 'critical'` im
  Thema `alarm`) → Alarm-Kanal mit Durchbruch von „Nicht stören“
  (`push_alarm`, abschaltbar → `push_alarm_std`). „mittel“ → Thema Hausalarm
  mit Ton, ohne Durchbruch. Entwarnung → lautlos.
* Gleiche Mitteilungs-`id` erneut = Aktualisierung: ersetzen, nicht neu klingeln.
* `revoke` mit der `id` des Alarms vor der Entwarnung: Alarm entfernen.
* Keine MAC-Adressen und BSSIDs in Titel, Text, `facts` und `data.wlan` — die
  Mitteilung kann an Nicht-Admins gehen.

## 5. Admin-API (Portal, Sitzung + CSRF + Admin)

| Methode | Pfad | Zweck |
|---|---|---|
| GET | `/api/v1/gateways/:id/wlan` | Zustand, Geräte (überwacht zuerst, dann der Netzwerk-Wächter, Gäste zuletzt), Heimnetz-Auswahl, Sensor, Empfänger |
| PUT | `/api/v1/gateways/:id/wlan` | `{ enabled?, devices?: [{ mac, tolerance? }], minDown?: 1…16 │ 'all', sensor? }` |
| GET | `/api/v1/gateways/:id/wlan/events?filter=all│alarms│radio│outage&before=<id>&limit=50` | Ereignisprotokoll des Heimnetzes |
| POST | `/api/v1/gateways/:id/wlan/ack` | `{ kind?: 'attack'│'sensor' }` „Gesehen“ |
| PUT | `/api/v1/gateways/:id/wlan/devices/:mac/name` | `{ name }` „Umbenennen“: der Name im Netzwerk-Wächter, leer oder `null` = zurück zum Hostnamen |

`sensor` (an das Gateway mit dem Stick, `sensor.gatewayId` aus GET): `{ enabled?,
networks?: [key] │ 'auto', channel?: 'follow' │ <kanal>, sensitivity?, scan?: true,
restart?: true }` – Netze nur über ihren Schlüssel aus `sensor.networks`, nie über
eine Adresse. GET liefert dazu `sensor.settings { enabled, channel, sensitivity,
auto, scanAt }`, `sensor.networks [{ key, ssid, band, channels, rssi, devices,
selected }]` und `sensor.thresholds`.

Die Einstellungen liegen in `gateway_features.settings.wlanguard`
(`PUT /:id/features { wlanguard: {...} }` geht auch). In der Gateway-Liste trägt
`GET /api/v1/gateways` je Gateway `wlan_guard`: `null` ohne die Fähigkeit
`wlanguard`, sonst `{ state, armed, watched, sensor, runsOn }` für das Abzeichen „WLAN-Wache“:
`alarm` (rot: Alarm läuft oder Funk-Sensor ausgefallen), `sensor` (grün: mit
laufendem Funk-Sensor), `watch` (grau: nur Ausfall-Wächter).

### Portal-Stellen

* Reiter **„WLAN-Wächter“** direkt nach „Funk“: Zustand, Funk-Sensor (Varianten
  oben), Ausfall-Wächter mit überwachten Geräten, Ereignisprotokoll,
  PMF-Hinweis. Der Ausfall-Wächter läuft standardmäßig auf dem Gateway selbst;
  „läuft auf“ schaltet ihn auf ein anderes Gateway des Heimnetzes (z. B. die
  NAS) um, die überwachten Geräte ziehen mit. Der Reiter eines Gateways zeigt
  und ändert dann die Einstellungen dieses Wächter-Gateways (`settingsGatewayId`).
* Reiter „Funktionen“, Gruppe „Heimnetz im Blick“: Schalter „WLAN-Wächter“
  (Übersicht `wlan`: `enabled`, `here`, `runsOn`, `watched`, `sensor`).
* Zustand der Übersicht: Prüfpunkt „WLAN-Wächter scharf: n Geräte überwacht …“
  bzw. Alarm; Kopf der Detailseite und Karte der Gateway-Liste: Abzeichen
  „WLAN-Wache“; Reiter „Funk“: Zeile des USB-WLAN-Sticks (nur Anzeige).
* Jede Geräte-Zeile zeigt unter dem Namen Hersteller, **MAC-Adresse** (Monospace,
  mit „Kopieren“) und die Lernphase, z. B. „Ring · aa:bb:cc:00:00:11 · Lernphase
  Tag 1 von 7“. Bei einer zufälligen (privaten) Adresse steht „private Adresse,
  kann sich ändern“ dabei. So lässt sich ein Gerät mit der App des Herstellers
  zuordnen (die Ring-App zeigt die MAC unter „Gerätezustand“); ein Hinweis über
  der Liste sagt das. IP-Adressen zeigt der Reiter weiterhin nicht.
* **„Umbenennen“** an jedem Gerät (überwacht oder nicht) öffnet einen Dialog und
  speichert den Namen über den Netzwerk-Wächter (`netwatch.update`, gleiche
  Prüfung und Länge, höchstens 80 Zeichen, auf allen Gateways des Heimnetzes,
  Protokoll `netwatch_device_changed`). Der Name erscheint damit auch in der
  Geräteliste „Netzwerk“, im Ereignisprotokoll und in den Hausalarm-Mitteilungen.
  Leer = zurück zum Hostnamen. Nur Admins (Sitzung + CSRF). GET liefert je Gerät
  dazu `hostname`, `named` (eigener Name gesetzt) und `renamable` (Eintrag im
  Netzwerk-Wächter vorhanden).
* Die MAC-Adresse steht nur auf dieser Admin-Seite: Mitteilungen (Titel, Text,
  `facts`, `data.wlan`) und der Plugin-Hook `homeAlarm` bleiben ohne MAC.

## 6. Protokoll und Aufbewahrung

`wlan_events`: 90 Tage, höchstens 1000 Zeilen je Gateway (beim Bericht und alle
6 Std.); beendete Vorfälle ebenso 90 Tage. Gespeichert werden nur Kennwerte
(Zähler, RSSI, Kanal, MACs der eigenen überwachten Geräte), keine Frames.
Zeilenarten: `alarm` (ein Vorfall, wird nachgeführt), `clear`, `device`
(Einzelgerät mit Dauer), `sensor`, `deauth`, `channel`.

## 7. Stufe 2 — Funk-Sensor

* Gateway (`gatecontrol-gateway`, `docs/wlanguard.md` „Stufe 2“): Dienst
  `wlanwache` (eigener Container, nur `NET_ADMIN`/`NET_RAW`), C-Hilfsprogramm
  `gc-wlanwache`, Watchdog, Kanal folgen, Suche nach den eigenen Netzen; Pi-Image
  mit Firmware, udev-Regel (NetworkManager `unmanaged`), Erkennung beim
  Einstecken.
* Server: Sensor-Einstellungen im Reiter „WLAN-Wächter“ (Schalter, Netz nach Name
  und Band, Kanal, Empfindlichkeit, „Neu suchen“, „Sensor neu starten“),
  `features.wlanguard.sensor` im Config-Pull, Varianten und Stick-Anzeige.
  `deauth` eines Sensor-Pi geht über `watcherOf` in den Vorfall des
  Wächter-Gateways ein – zusammen mit einem Gerät weg (± 2 Min.) „hoch“.

## 8. Plugins (`permissions.homeAlarm`)

Plugins mit der Berechtigung `homeAlarm` („Hausalarm-Ereignisse empfangen“)
erfahren jeden **Übergang** eines Vorfalls – etwa das Smart-Home-Plugin für
Ketten mit dem Auslöser „Hausalarm“. Code: `src/services/homeAlarm.js`; die
Schnittstelle steht in `docs/plugins.md` „Home alarm“.

| Übergang | ausgelöst in | Hook-Payload |
|---|---|---|
| neuer Vorfall „mittel“ oder „hoch“ (`wlan_outage`, `wlan_deauth`, `wlan_attack`) | `announce()` | `type: 'raised'`, `level`, `kind: outage \| deauth \| attack` |
| Hochstufen „mittel“ → „hoch“ | `raiseTo()` → `announce()` | `type: 'raised'`, `level: 'high'`, `kind: 'attack'` |
| Funk-Sensor ausgefallen (`wlan_sensor_down`) | `onSensorDown()` | `type: 'raised'`, `level: 'medium'`, `kind: 'sensor'` |
| Entwarnung (`wlan_clear`, `wlan_sensor_up`) | `finish()` | `type: 'cleared'`, `level: 'clear'` |

* Neue Zahlen eines laufenden Alarms (`refresh()`, höchstens alle 60 s) sind
  kein Übergang und lösen keinen Hook aus.
* Der Hook `homeAlarm` geht nur an laufende Plugins mit der Berechtigung, wird
  nicht abgewartet (10 s je Aufruf, Fehler im Plugin-Protokoll) und hält den
  Wächter nie auf – wie `homePresence`, `devicesChanged` und `cameraEvent`.
* Jeder Übergang wird einmal gespeichert (`home_alarm_events`, Migration 168,
  24 Stunden) mit der Kennung `wa:<Gateway>:<Vorfall>:<Stufe>` und einem
  steigenden Cursor `seq`. `gc.homeAlarm.events({ after })` liefert, was ein
  Plugin während eines Neustarts (Plugin, Update, Server) verpasst hat.
* Payload: Stufe, Art, Ursache, Gateway (Kennung und Name), Vorfall, Beginn,
  Ende, Zeitpunkt und nur die Zahlen `watched` und `down`. Nie MAC-Adressen,
  BSSIDs oder Gerätenamen – wie bei den Mitteilungen.
* Die Einstufung bleibt im Server: Ein Gateway allein kennt „hoch“ nicht. Ketten,
  die auf den Hausalarm reagieren, laufen deshalb am Server.
