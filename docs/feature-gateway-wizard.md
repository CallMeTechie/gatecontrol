# Gateway-Assistent „Gateway hinzufügen“

Gateways werden auf der Seite **Gateways** angelegt, nicht mehr über den Haken „Gateway“ im
Peer-Dialog. Der Assistent führt in vier Schritten durch Anlage, Einrichtung und ersten Start.

## Ablauf

1. **Name, Standort, Plattform:** Raspberry Pi · Synology NAS · Proxmox · anderer Linux-Rechner.
   Der Standort ist ein Gateway-Standort (optional, [feature-gateway-locations.md](feature-gateway-locations.md)):
   ein vorhandener oder „Neuer Standort …“, der direkt vor dem Gateway angelegt wird.
   Eine Peer-Gruppe setzt der Assistent nicht mehr.
2. **Nur Raspberry Pi:** Modell (Hinweis zur Leistung), Zigbee automatisch/aus, erweitert:
   Gerätename, Zeitzone, SSH-Public-Key. Ein Gateway läuft am LAN-Kabel — keine Netzwerk-Auswahl
   mehr. Nur der Pi Zero 2 W (kein LAN-Anschluss) fragt sein WLAN ab (SSID, Passwort, WLAN-Land,
   verstecktes Netz; WPA2 bzw. WPA2/WPA3-Mischbetrieb); ein USB-LAN-Adapter ist als Option genannt.
   Ein Modellwechsel blendet nur ein und aus, Eingaben bleiben. Nach dem Anlegen bzw. „Weiter“
   speichert `PUT /api/v1/gateways/:id/setup-extras` Gerätename (nur ein eigener), Zeitzone,
   SSH-Schlüssel (Typ + Schlüssel, ohne Kommentar) und Zigbee „aus“ in `gateway_meta.setup_extras`
   (Migration 173, serverseitig geprüft). Sie stehen in jeder gateway.env dieses Gateways
   (`GC_HOSTNAME`, `GC_PI_TIMEZONE`, `GC_PI_ZIGBEE`, `GC_PI_SSH_AUTHORIZED_KEY`); das Pi-Image
   übernimmt sie wie `settings.txt`, eine `settings.txt` auf der Karte hat Vorrang. Das
   WLAN-Passwort geht nie an den Server.
3. **„Gateway anlegen“** ruft den bestehenden Endpunkt `POST /api/v1/peers` mit
   `{ is_gateway: true, platform, location_id }` auf — gleiche Rechte, CSRF- und Lizenzprüfungen
   (`gateway_peers` → 403 mit `feature`). Danach steht `#setup/<id>` in der Adresse, ein
   Neuladen setzt die Einrichtung fort statt ein zweites Gateway anzulegen.
4. **Schritt 3 je Plattform**
   - *Raspberry Pi mit LAN-Anschluss (5, 4, 3 B+):* Image, Imager („Gerät wählen“ nach dem Modell
     aus Schritt 2: `gateway-kit.js` `piImagerDevice`, der Pi 3 B+ steht unter „Raspberry Pi 3“;
     das Modell merkt sich der Browser je Gateway für „Einrichtung fortsetzen“, unbekannt: kein
     Modell genannt), LAN-Kabel, die Einrichtungsseite des Pi (`http://gatecontrol.local`, sonst
     `http://<Adresse>:8642`), Serveradresse + Einrichtungscode wie bei Synology/Linux — der Code
     entsteht erst mit „Pi läuft – Code anzeigen“ (10 Minuten), „Neuen Code erzeugen“, der
     Schritt geht beim Einlösen von selbst weiter. Keine Einrichtungsdatei.
   - *Pi Zero 2 W:* zusätzlich die Einrichtungsdatei mit dem WLAN; der Code-Weg nur mit
     USB-LAN-Adapter. Den Code einlösen rotiert die Tokens: eine vorher geladene Datei gilt dann
     nicht mehr (gesagt im Schritt; danach fragt der Download nach). Die Datei herunterladen
     lässt einen Code gültig.
   - *Raspberry Pi (Image und Datei):* Link auf das Image des neuesten Releases bei der Update-Quelle (ACTIV.8;
     Name/Größe/sha256 aus `services/gatewayRelease.js`; noch unbekannt: kein Link, der Hinweis
     „Update-Quelle nicht erreichbar“), **`gatecontrol-setup.zip` wird im
     Browser gebaut** (`gatecontrol/gateway.env` + `gatecontrol/settings.txt`, ZIP ohne
     Kompression aus `public/js/gateway-kit.js`). WLAN-Passwort und SSH-Schlüssel verlassen den
     Browser nicht; die Eingaben werden dort geprüft (SSID ≤ 32 Byte, PSK 8–63 oder 64 Hex,
     Hostname RFC 1123, OpenSSH-Schlüssel ed25519/ecdsa/rsa ≥ 3072). Imager-Repository-URL
     (`/setup-info` `imager_repo_url`, fester Link der Update-Quelle) eingeklappt – nur über
     „Adresse kopieren“, nie als Text sichtbar.
   - *Synology und Linux:* **Einrichtungsseite des Gateways** (gatecontrol-gateway
     `docs/setup-page.md`). (1) Compose-Datei ohne Zugangsdaten zum Kopieren/Herunterladen
     (`gateway-kit.js` `buildCompose`, dieselbe Quelle wie das NAS-Paket und „Nur
     docker-compose.yml herunterladen“; Linux: Host/Bridge), für die Synology zusätzlich
     `gatecontrol-gateway-nas.zip` **ohne** `gateway.env` (`POST /api/v1/gateways/:id/setup-package`:
     Compose, `update.sh`, leere Ordner `config/`, `gateway-state/`, `gateway-cache/`; nichts wird
     rotiert). (2) `http://<Adresse>:8642` öffnen. (3) **Serveradresse** und **Einrichtungscode**
     getrennt, je mit „Kopieren“, Countdown, „Neuen Code erzeugen“
     (`POST /api/v1/peers/:id/gateway-pairing-code` → `{ code, server, token, expiresAt }`).
     Darunter die Warte-Anzeige: `setup-status.pairing.consumed_at` zeigt, dass das Gateway den Code
     eingelöst hat – der Assistent geht von selbst zu Schritt 4. Automatische Updates eingeklappt.
   - *Bisheriger Weg (Link „Lieber die Datei gateway.env herunterladen“):* Synology
     `gatecontrol-gateway-nas.zip` mit `config/gateway.env` (`POST …/setup-bundle`, rotiert),
     Aufgabenplaner-Befehl; Linux Compose (Host/Bridge), `gateway.env`, `update.sh`, Cron-Zeile.
   - *Proxmox:* Einzeiler mit Kopplungscode `CODE@host` (`/gateway-pairing-code`, 10 Minuten, neu
     erzeugbar). `install-pve.sh` kommt über den festen Link der Update-Quelle
     (`/setup-info` `install_script_url` = `…/gatecontrol-gateway/latest/install-pve.sh`); der
     Befehl enthält damit eine Adresse und wird **nur kopiert** („Befehl kopieren“: Zwischenablage,
     sonst verstecktes Textfeld, sonst das Eingabefeld des Browsers), nie angezeigt.
   - *Proxmox-Gateway mit Node.js < 22* (Telemetrie `runtime: 'native'`, `node_version`): der
     Zustand der Gateway-Seite warnt „Node.js … ist zu alt“ mit „Befehl kopieren“ für
     `install-pve.sh update <CTID>` auf dem Proxmox-Host (hebt Node.js an, Gateway ≥ 1.51.1).
5. **Live-Status** (`GET /api/v1/gateways/:id/setup-status`, Abfrage mit Back-off 3 s → 15 s,
   sofort bei `gc:gateway`-Ereignissen): angelegt → erster Kontakt (`gateway_meta.first_seen_at`,
   WireGuard-Handshake) → Hardware (Telemetrie `hardware` ab Gateway 1.17.0, ältere: übersprungen)
   → Zigbee/deCONZ (wenn `hardware.radios` ein Funkmodul meldet; „läuft“ aus der
   `route_reachability` der deCONZ-Route). Hilfe-Box nach 10 Minuten ohne Kontakt.

## gateway.env

Die Tokens liegen nur gehasht bzw. verschlüsselt auf dem Server. Direkt nach der Anlage hält der
Browser die `gateway.env` aus der Antwort im Speicher. Beim Fortsetzen (und für das NAS-Paket)
erzeugt der Server neue Tokens (`gateway-env/rotate`); war das Gateway schon verbunden, fragt der
Assistent vorher nach.

## „Zugang erneuern“

Gateway › „Mehr“ › **Zugang erneuern …** (`public/js/gateway-manage.js`): fragt immer nach, dann
`POST /api/v1/gateways/:id/renew-access` (nur Sitzung, CSRF). Der Server rotiert die Tokens
(die neuen werden verworfen) und stellt einen Einrichtungscode aus; die Antwort enthält nur
`{ code, server, expiresAt }`. Das laufende Gateway bekommt `403 invalid_token`, öffnet auf seiner
Einrichtungsseite die Code-Eingabe (Serveradresse dort fest) und holt sich mit dem Code eine neue
`gateway.env`. Ein deaktiviertes Gateway bekommt stattdessen `403 gateway_disabled` – dort öffnet
sich nichts. Gateways ohne die Capability `setup-page` (älter oder nie verbunden) gehen wie bisher
über den Assistenten bei Schritt 3 mit der Datei; der Link dorthin steht auch im Dialog.

## „Statusseite im Heimnetz“

Schalter pro Gateway im Reiter „Funktionen“ › „System“ (`gatewayFeatures` `setupPage.status`,
Standard an) → Config-Pull `features.setup_page.status`. Ohne Capability `setup-page` ausgegraut
mit Hinweis.

## „Im Smart Home einbinden“

`POST /api/v1/gateways/:id/smarthome` (nur Admin-Sitzung, CSRF, idempotent): legt — falls noch
keine da ist — eine **interne** HTTP-Route über dieses Gateway auf `127.0.0.1:8090` an
(Vorschlag `phoscon-<name>.<GC_DNS_DOMAIN>`, Lizenzgrenzen wie beim Anlegen einer Route) und weist
sie dem Zugriffsziel `gateway` des Plugins `gatecontrol-smarthome` zu (Aktivitätslog
`plugin_target_changed`). Leere Plätze und Zuweisungen gelöschter Routen bleiben stehen (die
Plugin-Gateways verweisen per Index auf ihr Ziel), die neue Route wird angehängt; eine volle Liste
wird vor dem Anlegen der Route abgelehnt, scheitert die Zuweisung, wird eine eben angelegte Route
wieder gelöscht (`target_failed`). Ausgeschaltetes Plugin: `plugin_disabled`.

Danach gibt GateControl deCONZ 60 s frei (`homeRadio.unlock`) und ruft seit 1.351.0 den Hook
`connectFromGateway({ target, index, name, unlocked })` des Plugins auf
(`gatewayWizard.linkSmarthome`): das Plugin holt den deCONZ-Schlüssel und legt sein Gateway mit dem
Namen des GateControl-Gateways an bzw. aktualisiert das, das dieses Ziel schon nutzt. Antwort
`smarthome: { state: 'connected', gateway: { id, name, created }, counts }`; ein Plugin ohne den Hook
(älter) → `{ state: 'manual' }` (dort „Phoscon verbinden“). Fehlercodes mit übersetzter Meldung
(`gwiz.err.<code>`): `plugin_not_running`, `smarthome_key` (Hinweis auf Phoscon „App
authentifizieren“), `smarthome_unreachable`, `smarthome_failed`. Route und Zuweisung bleiben dabei
stehen – ein zweiter Klick ist idempotent. „Phoscon öffnen“ erscheint nur, wenn diese Route existiert,
sonst der Hinweis `http://<hostname>:8090` im Heimnetz.

### Von der Statusseite des Gateways im Heimnetz

Die Statusseite des Gateways (Port 8642, ohne Anmeldung) zeigt bei Zigbee mit deCONZ den Knopf
„Im Smart Home einbinden ↗“ – nur einen Link nach `/gateways#gw/<id>/radio/smarthome`, dort löst er
nichts aus. GateControl bietet ihn im Config-Pull an (`features.setup_page.smarthome: true`), nur für
Gateways mit der Capability `setup-page-smarthome`, bei eingeschalteter Statusseite und solange
`gatewayWizard.smarthomeOffer` gilt: Smart-Home-Plugin installiert, eingeschaltet, mit Zugriffsziel,
Zigbee mit deCONZ (nicht aus) und die deCONZ-Route dieses Gateways dort noch nicht zugewiesen. So
ändert sich der Hash nur bei diesen Gateways.

Der Link öffnet das Gateway im Reiter „Funk“ (`gateways.js` ersetzt die Adresse sofort durch
`#gw/<id>/radio`) und fragt einmal mit Bestätigung, ob eingebunden werden soll
(`gateway-radio.js` `request`/`runPending`, Entscheidung `gateway-radio-kit.deeplinkStep`:
`install` | `z2m` | `already` | `not_running` | `confirm`). Erst nach „Im Smart Home einbinden“ im
Dialog geht `POST …/smarthome` – ein fremder Link kann höchstens die Frage öffnen.

Ohne Sitzung leitet GateControl auf `/login` um; das Fragment bleibt dabei im Browser. Die
Anmeldeseite trägt genau dieses Muster in `returnTo` ein (`login.njk`), der Server prüft es
(`middleware/auth.safeGatewayLink`: nur `/gateways#gw/<Zahl>/radio/smarthome`, aus der Zahl neu
gebaut) und schickt nach Passwort, Passkey, zweitem Faktor oder neuem Passwort dorthin zurück – nur
Administratoren, alle anderen auf ihre Startseite. Anmeldung über einen Verzeichnisdienst (SSO) nimmt
das Fragment nicht mit.

### Aus dem Smart-Home-Plugin („Gateway ersetzen“, seit 1.354.0)

Das Plugin bindet ein Gateway über `gc.radio.connectSmarthome(gatewayId, { actorId })` selbst ein
(`hostApi.radioConnect`): dieselben drei Schritte wie `POST …/smarthome` (`connectSmarthome`,
`homeRadio.unlock`, `linkSmarthome` mit dem Hook `connectFromGateway`), nur für das Plugin
`gatecontrol-smarthome` und nur, solange die Anfrage eines Administrators an das Plugin läuft (eine
ändernde, `personContext`). Fehler kommen als `ERR_SMARTHOME_LINK` mit dem Code des Knopfs als
`reason`. Welche Gateways in Frage kommen, sagt `gc.radio.gateways` (`smarthome.offer` =
`smarthomeOffer`, `smarthome.index` = der Platz der deCONZ-Route im Zugriffsziel). Siehe
docs/plugins.md, „The administrator's actions of Gateway › Funk“.

## Gateway-Seite und Peers

- Knopf „Gateway hinzufügen“ (`#add`), Karten „wartet auf ersten Start“ mit „Einrichtung
  fortsetzen“ (`#setup/<id>`, Schritt 3 der gespeicherten Plattform; ohne Plattform erst die
  Wahl in Schritt 1).
- Peers: Hinweis mit Link statt Gateway-Haken; im Bearbeiten-Dialog eines Gateways
  „Einrichtung erneut anzeigen“. Der bisherige Token-Dialog bleibt erreichbar.

## Daten

Migration 126 `gateway_meta_platform`: `platform` (`rpi`|`synology`|`proxmox`|`linux`|NULL),
`first_seen_at` (erster Heartbeat; bestehende Gateways: letzter Heartbeat).
