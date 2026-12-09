# WLAN-Wächter (Hausalarm): Vertrag Gateway ↔ Server ↔ App

Status: **Stufe 1 umgesetzt** (Ausfall-Wächter im Gateway-Prozess, Server,
Portal). Stufe 2 (Funk-Sensor `wlanwache` am Pi) und die Android-App bauen auf
diesem Vertrag auf; was dafür schon vorbereitet ist, steht jeweils dabei.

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

Nur vorhanden, solange der Wächter auf diesem Gateway an ist (fehlt es: aus;
so ändert sich der Config-Hash anderer Gateways nicht).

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
  sensor: { enabled: false },        // Stufe 2: iface, bssids, channel, sensitivity
}
```

* `tolerance`: `normal` = weg nach 3 Prüfungen ohne Antwort (≈ 45 s), `long` =
  6 Prüfungen (≈ 90 s), `auto` = `long`, sobald das Gerät in der Lernphase
  mindestens 2 Aussetzer hatte, sonst `normal`.
* `learnUntil`: Ende der Lernphase (7 Tage ab dem ersten Überwachen, Epoch ms).
  Aussetzer = mindestens eine Prüfung ohne Antwort, danach wieder Antwort.
* `sensorGateway`: der Server sucht ein anderes Gateway des Heimnetzes mit der
  Fähigkeit `wlanguard-sensor` und findet dessen MAC über `telemetry.lan_ip` in
  den Geräten des Netzwerk-Wächters des Wächter-Gateways.
* Der Router (Default-Gateway) wird immer mitgeprüft, ohne in der Liste zu stehen.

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
  sensor: { state: 'running'|'down'|'unsuitable', chip: 'MT7601U', bands: '2.4'|'2.4+5',
            monitor: true|false, driver: 'kernel'|'external', since, lastSeen, restarts } | null }   // Stufe 2
```

Der Server leitet daraus die Sensor-Varianten des Portals ab (`wlanGuard.sensorOf`):
`none` („kein Stick“, Hinweis mit Empfehlung MT7601U), `unsuitable` (Stick ohne
Monitor-Modus), `down` („ausgefallen“, rot; auch bei offenem `sensor_down`),
`ready` (bereit).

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
| GET | `/api/v1/gateways/:id/wlan` | Zustand, Geräte (überwacht zuerst, dann der Netzwerk-Wächter), Heimnetz-Auswahl, Sensor, Empfänger |
| PUT | `/api/v1/gateways/:id/wlan` | `{ enabled?, devices?: [{ mac, tolerance? }], minDown?: 1…16 │ 'all' }` |
| GET | `/api/v1/gateways/:id/wlan/events?filter=all│alarms│radio│outage&before=<id>&limit=50` | Ereignisprotokoll des Heimnetzes |
| POST | `/api/v1/gateways/:id/wlan/ack` | `{ kind?: 'attack'│'sensor' }` „Gesehen“ |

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
* Keine Adressen auf den Seiten: weder IP noch MAC werden angezeigt.

## 6. Protokoll und Aufbewahrung

`wlan_events`: 90 Tage, höchstens 1000 Zeilen je Gateway (beim Bericht und alle
6 Std.); beendete Vorfälle ebenso 90 Tage. Gespeichert werden nur Kennwerte
(Zähler, RSSI, Kanal, MACs der eigenen überwachten Geräte), keine Frames.
Zeilenarten: `alarm` (ein Vorfall, wird nachgeführt), `clear`, `device`
(Einzelgerät mit Dauer), `sensor`, `deauth`, `channel`.

## 7. Stufe 2 — was noch fehlt

* Gateway: Dienst `wlanwache`, `features.wlanguard.sensor` mit `iface`,
  `bssids`, `channel: 'follow'│<n>`, `sensitivity: 'low'│'medium'│'high'`,
  Fähigkeit `wlanguard-sensor`, `telemetry.features.wlanguard.sensor`.
* Server: Sensor-Einstellungen im Reiter (BSSID-Liste aus dem Suchlauf,
  Empfindlichkeit). Korrelation, Texte, `facts` und `data.wlan.radio` stehen
  schon.
