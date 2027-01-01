# Zigbee-Diagnose: Vertrag Gateway ↔ Server ↔ Plugin

Status: **Server umgesetzt** (Reiter „Funk“ › „Zigbee-Diagnose“, geführter Kanalwechsel, Thema
„Zigbee-Funk“, Host-API `gc.radio.events`). Gateway-Seite: `gatecontrol-gateway`, `docs/radio.md`
„Diagnose“ (Fähigkeiten `radio-diag`, `radio-channel`, `radio-netmap`, ab 1.67.0). Smart-Home-Plugin:
Zeitleiste „Was ist passiert?“ je Kette, Hinweis „Kette verlegen“, Räume über den Hook `zigbeeDiag`.

Code: `src/services/zigbeeDiag.js` (prüfen und kürzen, Namen/Räume, Befunde des Servers, Kanalwechsel mit
Sperren, Mitteilungen, Minuten-Takt), `src/routes/api/gatewayRadio.js` (Admin-API),
`public/js/gateway-radio-diag*.js` (Oberfläche), `src/services/notify/*` (Thema `radio`),
`src/services/plugins/hostApi.js` (`radio.events`).

## Grundsätze

- **Nur Administratoren** (der Reiter „Funk“ ist Admin-Sitzung, CSRF). Keine Plugin-Lizenz nötig.
- **Rechnen tut das Gateway** (Note, Befunde, Schwellen, Verlauf 7 Tage, Ringpuffer 48 h). Der Server fragt,
  prüft jede Antwort (Codes, Längen, Adressen) und fügt nur hinzu, was er selbst weiß.
- **Nichts Fremdes:** vom WLAN der Umgebung nur Kanal, Breite, Stärke – keine Netznamen, keine Adressen.
- **Kanalwechsel nie automatisch.** Geführt, mit Sicherung, Sperren und Nachkontrolle.
- **Ereignisse bleiben auf dem Gateway.** Der Server holt sie nur bei `gc.radio.events`.

## Admin-API (`/api/v1/gateways/:id/radio/zigbee/…`)

| Route | Antwort |
|---|---|
| `POST diag { refresh? }` | `{ diag }` – wie vom Gateway, dazu `grade` (good ≥ 75, fair ≥ 50, poor), `rooms` (Räume vom Plugin?), `devices[].room`, Befunde des Servers, `channelSupported`, `netmapSupported`, `job` (geplanter Wechsel) |
| `POST diag/wifi { rescan? }` | `{ wifi: { at, iface, source, own, perChannel: [{ ch 1–14, count, strongest, width }] } }` |
| `POST netmap` / `GET netmap` | zigbee2mqtt: 202 bzw. `{ netmap: { state, at, nodes, links } }`; 409 `too_soon` mit `retryAfter` |
| `POST channel/plan` | `{ plan: { current, best, scores }, stack, lock, alarm, job }` – `lock`: `alarm_armed` \| `firmware_update` \| `not_running` \| null |
| `POST channel/change { channel, at: now \| night, confirm: true }` | `{ accepted, job }`; 409 `alarm_armed` (mit `alarm`), `firmware_update`, `not_running`, `same`, `not_deconz`; 400 `invalid` (nur 11, 15, 20, 25) |
| `POST channel/status` | `{ job }` – geplant (Server) oder vom Gateway (`running`, `checking`, `done`, `failed`) |
| `POST channel/cancel` | `{ cancelled, job }` – nur ein für die Nacht geplanter Wechsel |

`GET /radio` trägt zusätzlich `diag: { supported, channelSupported, netmapSupported, minGateway, summary }`
(`summary` aus `telemetry.features.radio.zigbee.diag`) und `alarm`, sobald `radio-channel` da ist.

## Befunde

Vom Gateway: `router_nightly` (täglich zur selben Zeit lange weg, im Mittel ≥ 30 Min.: Wandschalter?),
`router_flaky_daily` (täglich zur selben Zeit kurze Aussetzer: schwache Funkverbindung?, ab Gateway mit dem Fix des
Tagesmusters), `flaps`, `device_gone`, `battery_low`, `battery_flaps`, `wifi_overlap`, `usb3`,
`undervoltage`, `restarts`, `rf_disconnected`, `pi_location`, `backup_restored`, `channel_missing` – je mit
`severity` (`bad` \| `warn` \| `info`), `devices`, `params` (≤ 8 einfache Werte). Ein unbekannter Code erscheint
als „Befund „…““ mit seiner Schwere.

Vom Server: `no_router_room` (nur mit Räumen des Plugins: ein Raum mit Batteriegeräten ohne Router mit
Dauerstrom; ein Router mit `router_nightly` oder `router_weak_daily` zählt nicht) und `server_chain` (Hinweis des
Plugins).

**Raumprüfung** (nur der Server kennt die Räume des Plugins, darum hier und nicht am Gateway): Für jeden Befund
`router_nightly` prüft der Server, ob ein anderer Router mit Dauerstrom im selben Raum in den Stunden, in denen der
Router weg war (`history` `0`), erreichbar war (`1` in ≥ 80 % und mindestens 4 dieser Stunden). Gilt das für alle
Router des Befunds, wird daraus `router_weak_daily` (warn, `params.room`): ein Wandschalter hätte den ganzen Raum
getrennt, eher ist die Funkverbindung schwach. Die Note steigt um den Unterschied der Gewichte (15 − 4), Zustand
und Grund der Router folgen. Gilt für das Tab und für die Mitteilungen (der 15-Minuten-Takt holt dafür auch Namen
und Räume des Plugins).

## Kanalwechsel

- deCONZ: nur 11, 15, 20, 25. zigbee2mqtt: nur Empfehlung und Anleitung (`not_deconz`).
- Sperren: Hausalarm des Heimnetzes scharf (`homeRadio.alarmState`, wie beim Firmware-Update),
  Firmware-Update läuft (`zigbee.state = updating` oder Auftrag `running`), deCONZ läuft nicht.
- „Jetzt“ geht sofort ans Gateway (`/api/radio/zigbee/channel/change { channel }`). „Heute Nacht um
  03:00“ (Zeitzone des Servers) wartet in `settings.zigbee_channel_plan_<id>`; der Minuten-Takt
  (`gatewayOps` → `zigbeeDiag.tick`) prüft **erneut** und sendet dann – sonst entfällt der Wechsel mit der
  Mitteilung `zigbee_channel_skipped`. Gründe: die Sperren, Gateway offline, Kanal inzwischen geändert
  (`channel_changed`, `same`), mehr als 30 Minuten zu spät, weil GateControl aus war (`late`), Not-Aus, der Zugang für Claude ist inzwischen aus (`claude_off`).
- 03:00 ist die Uhr an der Wand, auch in den Nächten der Zeitumstellung. Weniger als 15 Minuten vorher gilt
  die nächste Nacht. `nightOf` (ISO) im Aufruf: nur genau diese Nacht, und nie über einen geplanten Wechsel.
- **Nie doppelt:** Vor dem Senden steht `sending` im Plan. Endet GateControl dann oder antwortet das Gateway
  nicht, fragt der nächste Takt das Gateway nach seinem Auftrag (`…/channel/status`) und sendet nicht noch
  einmal. Ohne Antwort innerhalb von 30 Minuten: Mitteilung mit `unsure`.
- Aktivitätsprotokoll: `gateway_zigbee_channel_change` (Start/geplant), `…_locked`, `…_cancel`,
  `…_changed` / `…_failed` (einmal je Auftrag).

## Mitteilungen (Thema `radio`, „Zigbee-Funk“)

Nur Administratoren, Regel standardmäßig an (Priorität normal, `zigbee_weak` info). Der Server fragt `diag` alle 15 Minuten bei
Gateways mit `radio-diag`, die online sind und deren Zigbee läuft; Zustand je Gateway in
`settings.zigbee_diag_notice_<id>`.

| Zeile | Typen | wann |
|---|---|---|
| `zigbee_device` | `zigbee_device_gone` | Befund `device_gone` neu für ein Gerät (Schwellen rechnet das Gateway: Router 1 h, Batterie 2× Meldeabstand, ≥ 25 h); wieder gesehen → beim nächsten Mal erneut |
| | `zigbee_router_nightly` | Befund `router_nightly`, einmal je Gerät; erneut, wenn das Gerät 7 Tage ohne Befund war (oder nach einer milderen Mitteilung) |
| `zigbee_weak` | `zigbee_router_flaky` | Befund `router_flaky_daily` oder `router_weak_daily`, einmal je Gerät; erneut nach 7 Tagen ohne Befund |
| `zigbee_service` | `zigbee_deconz_restarted` | `restarts.last` neu und jünger als 6 h |
| | `zigbee_undervoltage` | Zähler steigt (erstes Mal: wenn `now`) |
| `zigbee_channel` | `zigbee_channel_missing` | nach dem Wechsel: Geräte in `missing`, nach 30 min und nach 24 h |
| | `zigbee_channel_skipped` | geplanter Wechsel um 03:00 nicht ausführbar |

Texte: `push.type.<Typ>` (Titel) und `push.body.<Typ>` in der Sprache des Servers mit den Werten aus den
Details der Aktivität (`{{names}}`, `{{gateway}}`, `{{from}}`, `{{to}}`, `{{room}}`, `{{channel}}`, `{{count}}`,
`{{reason}}`); Varianten `_one` (ein Gerät), `_room` (Raumprüfung) und `_rf` (Funkmodul verloren). Fehlt ein Wert,
steht „–“. Facts: `Gerät`/`Geräte` je nach Anzahl, `Gateway`, `Kanal`, bei den täglichen `ab`/`bis`. Android und
Windows zeigen Titel, Text und Facts generisch an.

„Batterie schwach“ bleibt beim Smart-Home-Plugin (`battery_low`) und wird nicht doppelt geschickt.

## Plugin

- `gc.radio.events(gatewayId, { actorId, since?, ieee? (eine oder bis 32), limit? 1–2000 })` → `{ gateway, events }` (docs/plugins.md).
- Hook `zigbeeDiag({ gatewayId, devices })` → `{ devices: [{ mac, name, room }], hints: [{ code: 'server_chain', chain, path }] }`.
  `path` (Ziel von „Kette öffnen“) ist relativ zur Plugin-Seite: `/rules?focus=chain:<id>`, `?focus=…` oder `#…`;
  `#chain:<id>` wird zu `/rules?focus=chain:<id>`, alles andere (Schema, Host, `//`, `..`) fällt weg (`zigbeeDiag.hintPath`).
