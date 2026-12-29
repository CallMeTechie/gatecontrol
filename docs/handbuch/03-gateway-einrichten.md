# 3. Gateway einrichten

[← Server einrichten](02-server-einrichten.md) · [Inhaltsverzeichnis](README.md) · [Weiter: Edge-Plugins und Smart Home →](04-edge-und-smart-home.md)

Ein Gateway richtest du immer über den **Assistenten** in GateControl ein. Er
legt das Gateway an, gibt dir die passenden Dateien und zeigt live, ob es sich
gemeldet hat. Danach folgst du der Anleitung für dein Gerät:

- [3.2 Synology NAS](#32-synology-nas)
- [3.3 Raspberry Pi](#33-raspberry-pi)
- [3.4 Linux-Rechner mit Docker](#34-linux-rechner-mit-docker)
- [3.5 Proxmox](#35-proxmox)
- [3.9 Container-Gateways (CON10ER)](#39-container-gateways-con10er)

Wo die Gateways stehen, ordnest du mit [Standorten](#36-standorte). Umbenennen,
abschalten und entfernen: [3.7 Gateway verwalten](#37-gateway-verwalten).

## 3.1 Der Assistent „Gateway hinzufügen“

1. Öffne in GateControl links „Geräte“ → „Gateways“.
2. Klicke oben rechts auf „Gateway hinzufügen“.
3. **Schritt 1:**
   - „Name“: zum Beispiel `NAS Keller`. Erlaubt sind Buchstaben a–z, Ziffern,
     Leerzeichen, Punkt, Binde- und Unterstrich (keine Umlaute, höchstens 63 Zeichen).
   - „Standort (optional)“: wo das Gateway steht, zum Beispiel „Zuhause“ oder
     „Büro“. Wähle einen vorhandenen Standort, „Neuer Standort …“ (Name, Ort
     und auf Wunsch die Adresse direkt darunter) oder lass „Kein Standort“
     stehen. Mehr dazu in [3.6](#36-standorte).
   - „Worauf soll das Gateway laufen?“: „Raspberry Pi“, „Synology NAS“,
     „Proxmox“ oder „Anderer Linux-Rechner“.
4. **Schritt 2** gibt es nur beim Raspberry Pi (siehe [3.3](#33-raspberry-pi)).
5. Klicke „Gateway anlegen und weiter“.
6. **Schritt 3** zeigt die Anleitung für dein Gerät. Folge dem Abschnitt unten.
7. **Schritt 4** wartet auf das Gateway und hakt ab: „Gateway angelegt“ →
   „… hat sich gemeldet“ → „Tunnel steht“ → „Hardware erkannt“.
8. Klicke „Fertig – zum Gateway“.

Du kannst den Assistenten jederzeit schließen, auch während Schritt 4 wartet –
die Einrichtung läuft auf dem Gerät weiter. Das Gateway meldet sich von selbst
beim Server; GateControl sucht es nicht im Netz und braucht keine IP-Adresse.
Das Gateway erscheint dann als Karte mit „wartet auf ersten Start“. Mit
„Einrichtung fortsetzen“ siehst du den Stand und es geht weiter, wo du
aufgehört hast.

### Die Einrichtungsseite des Gateways

Auf der Synology, auf einem Linux-Rechner und auf einem Raspberry Pi mit
LAN-Anschluss gibt es nichts mehr herunterzuladen, das Zugangsdaten enthält. Das Gateway startet ohne
Zugangsdatei und zeigt, solange es nicht verbunden ist, im Heimnetz eine
eigene Seite:

```
http://<Adresse des Geräts>:8642
```

Dort gibst du zwei Angaben aus Schritt 3 des Assistenten ein:

- **Serveradresse** – die Adresse, unter der du GateControl öffnest, zum
  Beispiel `gate.example.de`.
- **Einrichtungscode** – `XXXX-XXXX-XXXX-XXXX`. Er gilt 10 Minuten und nur
  einmal; „Neuen Code erzeugen“ macht einen neuen.

Nach „Verbinden“ holt sich das Gateway seine Zugangsdaten selbst, speichert
sie im Ordner `config` und zeigt jeden Schritt. Der Assistent in GateControl
wartet so lange und geht von selbst weiter.

Gut zu wissen:

- Die Seite gibt es **nur im Heimnetz**. Aus dem Internet und über den Tunnel
  antwortet sie nicht, und sie zeigt nie Schlüssel oder Zugangsdaten.
- Fehlt dem Gerät etwas (kein Internet, falsche Uhrzeit, VPN-Gerät fehlt,
  Ordner `config` nicht beschreibbar), sagt die Seite, was zu tun ist. Auf der
  Synology gilt das nicht für das VPN-Gerät: Fehlt dort `/dev/net/tun`, startet
  der Container gar nicht, und die Seite gibt es noch nicht – siehe
  [FAQ](07-faq.md#devnettun-fehlt-synology).
- Nach dem Verbinden zeigt dieselbe Adresse nur noch den Zustand. Das lässt
  sich pro Gateway abschalten: [Statusseite im Heimnetz](05-funktionen.md#statusseite-im-heimnetz).
- Höchstens 5 Versuche in 5 Minuten. Danach heißt es „Zu viele Versuche“.
- Meldet die Seite „… antwortet nicht“ oder „Unter … antwortet kein
  GateControl“: Prüfe die Serveradresse.

**Der bisherige Weg bleibt:** In Schritt 3 steht unten „Lieber die Datei
gateway.env herunterladen (bisheriger Weg)“. Diese Dateien enthalten den
Zugangsschlüssel des Gateways. Jeder neue Download erzeugt einen neuen
Schlüssel – nur die zuletzt heruntergeladene Datei gilt. War das Gateway schon
verbunden, fragt der Assistent vorher nach, weil das laufende Gateway sonst die
Verbindung verliert. Der Raspberry Pi hat seinen eigenen Ablauf
([3.3](#33-raspberry-pi)): die Seite unter `http://gatecontrol.local`, beim
Pi Zero 2 W die Einrichtungsdatei. Proxmox richtet sich wie bisher ein
([3.5](#35-proxmox)).

**Prüfen:** Unter „Gateways“ steht eine Karte mit dem Namen deines Gateways.

## 3.2 Synology NAS

Du brauchst DSM 7.2 oder neuer und das Paket **Container Manager** aus dem Paket-Zentrum.

### Schritte

1. Wähle im Assistenten „Synology NAS“ und klicke „Gateway anlegen und weiter“.
2. Schritt 3 zeigt die Compose-Datei. Sie enthält keine Zugangsdaten und ist
   für alle Gateways gleich. Klicke „Als Paket mit Ordnern (ZIP)“ – das Paket
   `gatecontrol-gateway-nas.zip` bringt die `docker-compose.yml`, das
   Update-Skript `update.sh` und die leeren Ordner `config`, `gateway-state`
   und `gateway-cache` mit.
3. Öffne in DSM die **File Station** → Ordner `docker` und lege dort einen
   Ordner `gatecontrol-gateway` an.
4. Lade die ZIP-Datei in diesen Ordner hoch. Rechtsklick auf die ZIP →
   „Extrahieren“ → in diesen Ordner.

   So sieht der Ordner jetzt aus:

   ```
   docker/gatecontrol-gateway/
   ├─ docker-compose.yml
   ├─ update.sh
   ├─ config/
   ├─ gateway-state/
   └─ gateway-cache/
   ```

   > **Synology legt fehlende Ordner nicht an.** Fehlt ein Ordner, den die
   > Compose-Datei einbindet, bricht der Start mit `Bind mount failed: … does not exist`
   > ab. Das Paket bringt `config/`, `gateway-state/` und `gateway-cache/` mit.
   > Kopierst du die Compose-Datei stattdessen („Kopieren“) und fügst sie im
   > Container Manager ein, legst du die drei Ordner vorher in der File Station an.

5. Öffne den **Container Manager** → „Projekt“ → „Erstellen“.
6. Projektname: `gatecontrol-gateway`. Pfad: der Ordner `docker/gatecontrol-gateway`.
7. Wähle „Vorhandene docker-compose.yml verwenden“ → „Weiter“ → „Fertig“.
   Der Container Manager lädt jetzt die Images (dafür braucht die NAS Zugang zu
   `ghcr.io` und Docker Hub) und startet drei Container: `gateway`, `edge` und `mqtt`.

   > Die Meldung **„Your kernel does not support PIDs limit …“** ist harmlos.
   > Der Kernel der Synology kann die Prozess-Grenze (`pids_limit`) nicht
   > setzen. Docker lässt sie weg, alles andere läuft normal.

   > **Startet das Projekt nicht und die Meldung nennt `/dev/net/tun`**, fehlt
   > der Synology das VPN-Gerät. Dagegen hilft eine Aufgabe im Aufgabenplaner
   > (ohne SSH, Benutzer `root`, Ereignis „Hochfahren“): Sie lädt das Modul
   > `tun`, legt das Gerät an und startet danach das Gateway – auch nach jedem
   > Neustart der NAS. Das Skript zum Kopieren zeigt der Assistent; Schritte
   > und Erklärung stehen in der [FAQ](07-faq.md#devnettun-fehlt-synology).

8. Öffne im Browser im Heimnetz `http://<Adresse der Synology>:8642` – die
   [Einrichtungsseite des Gateways](#die-einrichtungsseite-des-gateways).
9. Trage **Serveradresse** und **Einrichtungscode** aus dem Assistenten ein
   (jeweils mit „Kopieren“) und klicke „Verbinden“. Die Seite zeigt: Code
   angenommen → Zugangsdaten gespeichert → VPN-Tunnel → GateControl meldet das
   Gateway als online.

10. Der Assistent geht von selbst zu Schritt 4.
11. **Automatische Updates (einmalig, empfohlen):** „Systemsteuerung“ →
    „Aufgabenplaner“ → „Erstellen“ → „Geplante Aufgabe“ → „Benutzerdefiniertes Skript“.
    - Benutzer: `root`
    - Zeitplan: täglich, jede Minute wiederholen
    - Befehl: kopiere ihn aus dem Assistenten (unten in Schritt 3 aufklappen). Er sieht so aus:

      ```bash
      PATH=/usr/local/bin:$PATH GATEWAY_STATE_DIR=/volume1/docker/gatecontrol-gateway/gateway-state GC_GW_COMPOSE_DIR=/volume1/docker/gatecontrol-gateway bash /volume1/docker/gatecontrol-gateway/update.sh
      ```

      Liegt der Ordner `docker` auf einem anderen Volume, ersetze `volume1`.

**Prüfen:**

- Container Manager → „Container“: `gatecontrol-gateway-gateway-1`,
  `gatecontrol-gateway-edge-1` und `gatecontrol-gateway-mqtt-1` laufen.
- Die Seite des Gateways zeigt „Verbunden“, der Assistent „NAS hat sich
  gemeldet“ und „Tunnel steht“.

Kommt nach 10 Minuten nichts: Läuft das Projekt („Aktiv“)? Was zeigt
`http://<Adresse der Synology>:8642`? Das Protokoll (Container Manager →
„Container“ → `…-gateway-1` → „Protokoll“) nennt den Grund.

**Bisheriger Weg (mit Datei):** „Lieber die Datei gateway.env herunterladen“
im Assistenten. Das Paket `gatecontrol-gateway-nas.zip` enthält dann zusätzlich
`config/gateway.env` – nach dem Extrahieren die ZIP löschen, sie enthält den
Zugangsschlüssel. Die Einrichtungsseite brauchst du dann nicht.

### Edge auf der Synology

Für [Edge-Plugins](04-edge-und-smart-home.md) ist auf der Synology nichts
weiter zu tun: Der Container `edge` läuft ohne eigenes Netz, der Container
`gateway` erledigt seine Verbindungen und prüft sie. Ein Kernel-Modul (früher
`xt_owner`) oder SSH braucht es nicht. Stammt die Compose-Datei von vor
Gateway 1.23.0, zeigt GateControl „Compose-Datei veraltet“ – dann die aktuelle
Datei herunterladen, siehe
[Kapitel 4](04-edge-und-smart-home.md#compose-datei-veraltet).

## 3.3 Raspberry Pi

Du brauchst: einen Raspberry Pi 5, 4, 3 B+ oder Zero 2 W, eine microSD-Karte
(mindestens 16 GB, Klasse A1/A2), einen PC mit Kartenleser und den kostenlosen
[Raspberry Pi Imager](https://www.raspberrypi.com/software/). Docker- oder
Linux-Kenntnisse sind nicht nötig.

Es gibt zwei Wege, je nach Modell:

- **Pi mit LAN-Anschluss** (Pi 5, 4, 3 B+): nur mit LAN-Kabel, ohne
  Einrichtungsdatei. Du gibst auf der Seite des Pi Serveradresse und
  Einrichtungscode ein. Das eingebaute WLAN des Pi bleibt aus.
- **Pi Zero 2 W (WLAN):** Er hat keinen LAN-Anschluss. Er verbindet sich per
  WLAN, die WLAN-Daten kommen mit der Einrichtungsdatei auf die Karte.

Im Assistenten wählst du in Schritt 2 das Modell. Schritt 3 zeigt dann genau
den passenden Weg. Wechselst du das Modell, bleibt alles Eingetragene erhalten.

### Pi mit LAN-Anschluss (Pi 5, 4, 3 B+)

1. Wähle im Assistenten „Raspberry Pi“ und klicke „Weiter“.
2. **Schritt 2 – „Raspberry Pi einstellen“:**
   - „Modell“: dein Pi.
   - „Zigbee-Funkmodul“: „Automatisch erkennen“ (für RaspBee II oder ConBee) oder „Aus“.
   - „Erweitert (optional)“: Gerätename, Zeitzone, SSH-Schlüssel. Ohne
     SSH-Schlüssel bleibt SSH aus.
3. Klicke „Gateway anlegen und weiter“. Deine Einstellungen aus Schritt 2
   speichert GateControl für dieses Gateway. Der Pi bekommt sie beim
   Verbinden mit, eine Datei ist nicht nötig.
4. Lade das „Pi-Image“ (`.img.xz`) herunter.
5. Starte den Raspberry Pi Imager:
   1. „Gerät wählen“ → der Eintrag, den der Assistent nennt. Er richtet sich
      nach deinem Modell: „Raspberry Pi 5“, „Raspberry Pi 4“ oder
      „Raspberry Pi 3“. Den Pi 3 B+ findest du unter „Raspberry Pi 3“.
   2. „OS wählen“ → ganz unten „Eigenes Image verwenden“ → die `.img.xz`-Datei. Nicht entpacken.
   3. „SD-Karte wählen“ → deine Karte.
   4. Bei „Einstellungen anpassen?“ **Nein** wählen.
   5. „Schreiben“ und warten (ca. 5–10 Minuten).
6. Karte sicher auswerfen, in den Pi stecken, **LAN-Kabel zum Router**
   anschließen, Strom an. Der erste Start dauert 3–5 Minuten.
7. Öffne im Browser eines Geräts im selben Heimnetz die Seite des Pi:
   `http://gatecontrol.local`. So heißt der Pi, solange er noch nicht
   verbunden ist. Lösen Router oder Rechner `.local`-Namen nicht auf, nimm die
   Adresse des Pi aus der Geräteliste deines Routers:
   `http://<Adresse des Pi>:8642`. Hast du im Imager einen eigenen Namen
   vergeben, heißt die Seite `http://<Name>.local`. Der Pi zeigt
   „Mit GateControl verbinden“.
8. Klicke im Assistenten „Pi läuft – Code anzeigen“. Gib die
   **Serveradresse** und den **Einrichtungscode** auf der Seite des Pi ein,
   beides lässt sich kopieren. Der Code gilt 10 Minuten und nur einmal.
   Deshalb erscheint er erst auf Knopfdruck. Ist er abgelaufen, klicke
   „Neuen Code erzeugen“.
9. Nach „Verbinden“ holt sich der Pi seine Zugangsdaten und deine
   Einstellungen. Der Assistent geht von selbst zu Schritt 4.

Mehr zur Seite steht unter
[Die Einrichtungsseite des Gateways](#die-einrichtungsseite-des-gateways).

**Deine Einstellungen beim Code-Weg:** Ohne eigenen Gerätenamen nennt sich
der Pi `gc-<Name des Gateways>`. Einen eigenen Namen, die Zeitzone, den
SSH-Schlüssel und „Zigbee: Aus“ bekommt der Pi mit dem Verbinden. Der
Gerätename wirkt bei jedem Pi-Image. Zeitzone, SSH-Schlüssel und „Zigbee:
Aus“ übernimmt erst ein aktuelles Pi-Image. Ein älteres läuft mit
`Europe/Berlin`, ohne SSH und mit Zigbee-Erkennung. Zigbee schaltest du dann
unter „Funk“ aus. Liegt eine `settings.txt` auf der Karte, hat sie Vorrang.

**Prüfen:** Der Assistent zeigt „Pi hat sich gemeldet“ und „Tunnel steht“.

### Pi Zero 2 W (WLAN)

1. Wähle im Assistenten „Raspberry Pi“ und klicke „Weiter“.
2. **Schritt 2:** „Modell“ → „Pi Zero 2 W“. Darunter erscheinen die
   WLAN-Felder:
   - „WLAN-Name (SSID)“ und „WLAN-Passwort“. Der Zero 2 W funkt nur im
     2,4-GHz-Band, mit WPA2 oder dem WPA2/WPA3-Mischbetrieb. Reines WPA3 und
     WPA-Enterprise gehen nicht.
   - „WLAN-Land (Funkregeln)“, zum Beispiel `DE`.
   - „Zigbee-Funkmodul“ und „Erweitert“ wie oben.
3. Klicke „Gateway anlegen und weiter“.
4. Lade das „Pi-Image“ und die „Einrichtungsdatei (gatecontrol-setup.zip)“ herunter.
5. Schreib das Image mit dem Raspberry Pi Imager wie oben. „Gerät wählen“ →
   „Raspberry Pi Zero 2 W“.
6. Zieh die Karte ab und steck sie wieder ein. Es erscheint ein Laufwerk **`bootfs`**.
7. Entpacke die `gatecontrol-setup.zip` **direkt** auf `bootfs`, nicht in
   einen eigenen Unterordner. Danach sieht es so aus:

   ```
   bootfs/
   └─ gatecontrol/
      ├─ gateway.env
      └─ settings.txt
   ```

8. Karte sicher auswerfen, in den Pi stecken, Strom an.
9. Klicke im Assistenten „Pi ist eingesteckt – weiter“. Der erste Start dauert 3–5 Minuten.

Der Pi übernimmt `gateway.env`, WLAN-Passwort und SSH-Schlüssel beim Start und
löscht sie danach von der Karte. Lass die Karte bis dahin nicht herumliegen.
Das WLAN-Passwort geht nie an den Server.

**Mit USB-LAN-Adapter** (zum Beispiel mit RTL8152/RTL8153 oder AX88179) geht
beim Zero 2 W auch der Code-Weg ohne Datei. Klicke dazu in Schritt 3 auf
„Serveradresse und Einrichtungscode nutzen“.

**Datei und Code zusammen:** Das Herunterladen der Einrichtungsdatei macht
einen angezeigten Code nicht ungültig. Umgekehrt schon: Verbindest du den Pi
per Code, bekommt er einen neuen Zugangsschlüssel. Eine vorher
heruntergeladene Einrichtungsdatei gilt dann nicht mehr. Leg sie danach nicht
mehr auf die Karte, sonst übernimmt der Pi beim nächsten Start den alten
Schlüssel. War der Pi schon verbunden, fragt der Assistent vor einer neuen
Datei nach.

### Fehlersuche

- **Die Seite des Pi öffnet sich nicht (Pi mit LAN-Anschluss):** Leuchten die
  Lämpchen am LAN-Anschluss? Der Pi verbindet sich nur per Kabel. Warte nach
  dem Einschalten 3–5 Minuten. Nimm statt `gatecontrol.local` die Adresse aus
  der Geräteliste deines Routers (`http://<Adresse des Pi>:8642`).
- **Der Zero 2 W meldet sich nicht oder zeigt „Mit GateControl verbinden“:**
  Er hat die Einrichtungsdatei nicht gefunden. Häufig wurde die ZIP in einen
  Unterordner entpackt, etwa `bootfs/gatecontrol-setup/gatecontrol/…`.
  Richtig ist `bootfs/gatecontrol/gateway.env`. Verschieb den Ordner
  `gatecontrol` direkt nach `bootfs` und starte den Pi neu. Oder nimm mit
  USB-LAN-Adapter den Code-Weg.
- **Kommt nach 10 Minuten nichts:** Steck die Karte in den PC. Die Datei
  `bootfs/gatecontrol/STATUS.txt` nennt den Grund.
- **WLAN bei einem Pi mit LAN-Anschluss:** Neue Installationen haben das
  eingebaute WLAN aus. Ein Pi, der schon per WLAN läuft, bleibt nach einem
  Update online. Unter „Gerät & Software“ steht dann „WLAN-Betrieb wird nicht
  mehr unterstützt – bitte auf LAN umstellen“.

### settings.txt

Die Datei `bootfs/gatecontrol/settings.txt` enthält eine Einstellung pro Zeile,
`NAME=WERT`, **ohne Anführungszeichen**. Beim Pi Zero 2 W füllt der Assistent
sie für dich. Beim Pi mit LAN-Anschluss brauchst du sie nicht. Du kannst sie
dort aber von Hand anpassen, sie hat Vorrang. Die wichtigsten Einträge:

| Eintrag | Bedeutung |
|---|---|
| `HOSTNAME` | Gerätename im Netz |
| `ZIGBEE` | `auto`, `on` oder `off` |
| `EDGE` | `on` (Standard) oder `off` – Edge-Container und MQTT-Broker |
| `TIMEZONE` | Zeitzone des Pi, z. B. `Europe/Berlin` |
| `WIFI_SSID`, `WIFI_PSK`, `WIFI_COUNTRY`, `WIFI_HIDDEN` | WLAN – nur beim Pi Zero 2 W |
| `SSH_AUTHORIZED_KEY` | öffentlicher SSH-Schlüssel (Benutzer `gcadmin`) |
| `CACHE_DIR` | Ordner für den [Zwischenspeicher](05-funktionen.md#zwischenspeicher), am besten auf einem USB-Datenträger |

Ein falscher Wert steht danach in `STATUS.txt`. Alle Einträge erklärt die
[Pi-Anleitung im Gateway-Repository](https://github.com/CallMeTechie/gatecontrol-gateway/blob/main/docs/deployment/raspberry-pi.md#settingstxt-wlan-zeitzone-ssh).

**Updates:** Das Image hat das Auto-Update schon eingebaut. Du musst nichts einrichten.

**Zigbee:** Erkennt der Pi ein RaspBee II oder ConBee, startet er deCONZ mit.
Öffne dann Phoscon (`http://<IP-des-Pi>:8090`) und setze **sofort** ein Passwort.
Soll Amazon Alexa die Geräte finden: [Für Amazon Alexa freigeben](05-funktionen.md#für-amazon-alexa-freigeben).

## 3.4 Linux-Rechner mit Docker

Du brauchst einen Linux-Rechner mit Docker und Docker Compose im selben Netz
wie deine Geräte. Das WireGuard-Kernelmodul muss vorhanden sein (Standard bei
Debian 11+ und Ubuntu 22.04+).

### Schritte

1. Wähle im Assistenten „Anderer Linux-Rechner“ und klicke „Gateway anlegen und weiter“.
2. „Netzwerkmodus“: **„Host (empfohlen)“**. Nur damit gehen L4-Routen,
   Wake-on-LAN, Edge-Plugins und die Funktionen aus Kapitel 5.
3. Lege auf dem Linux-Rechner einen Ordner an und speichere die Compose-Datei
   aus dem Assistenten dort als `docker-compose.yml` („Kopieren“ oder
   „Herunterladen“). Sie enthält keine Zugangsdaten:

   ```bash
   sudo mkdir -p /opt/gatecontrol-gateway
   cd /opt/gatecontrol-gateway
   sudo nano docker-compose.yml      # Inhalt aus dem Assistenten einfügen, speichern
   ```

4. Starte das Gateway:

   ```bash
   sudo docker compose up -d
   ```

   Docker legt die Ordner `config`, `gateway-state` und `gateway-cache` selbst an.

5. Öffne im Browser im Heimnetz `http://<Adresse des Rechners>:8642` – die
   [Einrichtungsseite des Gateways](#die-einrichtungsseite-des-gateways) –,
   trage **Serveradresse** und **Einrichtungscode** aus dem Assistenten ein und
   klicke „Verbinden“. Der Assistent geht danach von selbst zu Schritt 4.
6. **Automatische Updates (einmalig, empfohlen):** Lade `update.sh` aus dem
   Assistenten (unten in Schritt 3 aufklappen) nach `/opt/gatecontrol-gateway`,
   öffne `sudo crontab -e` und füge die Zeile aus dem Assistenten ein:

   ```
   * * * * * PATH=/usr/local/bin:$PATH GATEWAY_STATE_DIR=/opt/gatecontrol-gateway/gateway-state GC_GW_COMPOSE_DIR=/opt/gatecontrol-gateway bash /opt/gatecontrol-gateway/update.sh
   ```

**Prüfen:**

- `sudo docker compose ps` zeigt `gateway`, `edge` und `mqtt` als laufend.
- Die Seite des Gateways zeigt „Verbunden“, der Assistent „Gateway hat sich
  gemeldet“ und „Tunnel steht“.
- Wenn nicht: `sudo docker compose logs gateway` nennt den Grund.

Im Netzwerkmodus „Bridge“ gibt die Compose-Datei den Port 8642 der
Einrichtungsseite frei (`ports: "8642:8642"`).

**Bisheriger Weg (mit Datei):** „Lieber die Datei gateway.env herunterladen“
im Assistenten, dann `docker-compose.yml`, `gateway.env` und `update.sh`
herunterladen, `gateway.env` nach `/opt/gatecontrol-gateway/config/` legen
(`sudo chmod 600 config/gateway.env`) und `sudo docker compose up -d`.

## 3.5 Proxmox

Du brauchst Proxmox VE 8 oder neuer und die Shell des Hosts (Weboberfläche → Knoten → „Shell“).

1. Wähle im Assistenten „Proxmox“ und klicke „Gateway anlegen und weiter“.
2. Kopiere den angezeigten Befehl und führe ihn in der Proxmox-Shell aus. Er
   legt einen LXC-Container mit dem Gateway an und koppelt ihn mit einem
   Einmal-Code. Der Code gilt 10 Minuten; mit „Neuen Code erzeugen“ bekommst du einen neuen.
3. Warte 1–3 Minuten.

Dieser Weg installiert das Gateway **ohne Docker**. Edge-Plugins und der
MQTT-Broker brauchen den Edge-Container und laufen dort deshalb nicht. Wer sie
braucht, nimmt in einer VM den Weg [3.4](#34-linux-rechner-mit-docker).
GateControl sagt das auch beim Gateway selbst: in den Reitern „Edge-Plugins“
und „MQTT“ und in der Zeile „Edge-Plugins & MQTT“ steht „Kein Edge-Container
auf diesem Gateway“. Das ist ein Hinweis – die Schalter bleiben bedienbar.

**Prüfen:** Der Assistent zeigt „Gateway hat sich gemeldet“.

## 3.6 Standorte

Ein Standort sagt, wo ein Gateway steht – zum Beispiel „Zuhause“, „Büro“ oder
„Eltern“. Mit mehreren Gateways an verschiedenen Orten behältst du so den
Überblick. Ein Standort hat einen Namen und auf Wunsch eine Adresse (Straße,
PLZ, Ort, Land). Die Peer-Gruppe eines Gateways ist etwas anderes und bleibt,
wie sie ist (änderbar im Gateway unter „Mehr“ → „Name und Gruppe ändern …“,
siehe [3.7](#37-gateway-verwalten)).

**Standorte anlegen und ändern:**

1. „Geräte“ → „Gateways“ → oben „Standorte“.
2. „Neuer Standort“: Name eingeben, die Adresse ist freiwillig. „Standort anlegen“.
3. Mit dem Stift änderst du einen Standort, mit dem Papierkorb löschst du ihn.
   Stehen dort noch Gateways, fragt GateControl nach. Die Gateways bleiben,
   wie sie sind, und stehen danach unter „Ohne Standort“.

**Den Standort eines Gateways festlegen:**

- beim Anlegen im Assistenten (Schritt 1, siehe [3.1](#31-der-assistent-gateway-hinzufügen)), oder
- im Gateway: „Mehr“ → „Standort ändern …“, in der Übersicht in der Karte
  „Gerät & Software“ bei „Standort“ oder über den Standort oben unter dem Namen.
  Ist das Gateway in einem Pool, kannst du den Standort mit
  „Auch für … übernehmen“ gleich für den Pool-Partner setzen.

**Die Liste nach Standort:** Sobald es einen Standort gibt, ordnet die Seite
„Gateways“ die Gateways nach Standort – je Standort ein Abschnitt mit Adresse
und „x von y online“, „Ohne Standort“ zuletzt. Mit „Gruppieren nach:
Standorte | Pools“ wechselst du zur Ansicht nach Pools; dort steht der
Standort auf jeder Karte. Der Browser merkt sich deine Wahl. Standorte ohne
Gateway stehen nur im Dialog „Standorte“.

Standorte verwalten nur Admins. Sie stecken in der Sicherung und kommen mit
der Wiederherstellung zurück.

**Prüfen:** Unter „Gateways“ steht dein Gateway im Abschnitt seines Standorts.

## 3.7 Gateway verwalten

Gateways verwaltest du nur noch auf der Seite „Gateways“ – die Seite
„Peers / Clients“ zeigt ausschließlich Geräte wie Handys und Laptops. Öffne
„Geräte“ → „Gateways“, klicke auf dein Gateway und dann oben rechts auf
„Mehr“. Unter „Verwalten“ findest du:

- **Name und Gruppe ändern …** – Name, Beschreibung und Peer-Gruppe.
- **Zugang erneuern …** – macht den bisherigen Zugang des Gateways ungültig,
  zum Beispiel wenn eine `gateway.env` in falsche Hände geraten sein könnte.
  GateControl fragt immer vorher: Das laufende Gateway verliert sofort die
  Verbindung. Danach zeigt GateControl **Serveradresse** und
  **Einrichtungscode**. Öffne im Heimnetz die Seite des Gateways
  (`http://<Adresse des Gateways>:8642`) – nach etwa zwei Minuten fragt sie
  nach einem neuen Code. Gib beides dort ein; die Serveradresse ist auf der
  Seite fest, ändern lässt sich nur der Code. Routen und Einstellungen bleiben.
  Ältere Gateways ohne diese Seite und Gateways mit nur lesbarem Ordner
  `config` bekommen stattdessen wie bisher eine neue Datei (der Assistent bei
  Schritt 3, „gateway.env neu herunterladen“).
- **Schlüssel erneuern …** – gibt dem Gateway ein neues WireGuard-Schlüsselpaar
  **und einen PresharedKey**. Ein aktuelles Gateway holt die neuen Schlüssel
  selbst ab; du musst nicht ins Heimnetz, und der Tunnel läuft mit dem alten
  Schlüssel weiter, bis das Gateway sie abgeholt hat. Danach startet es neu
  (etwa 30 Sekunden ohne Routen). Holt es sie nicht innerhalb von 15 Minuten
  ab, bleibt der alte Schlüssel gültig – nichts geht verloren. Ältere Gateways
  (oder solche mit nur lesbarem Ordner `config`) werden stattdessen mit einem
  Einrichtungscode neu gekoppelt; der Dialog sagt dann, dass ein Update des
  Gateways den automatischen Weg möglich macht.
- **Proxy-Port ändern …** – der Port, auf dem das Gateway im Tunnel Anfragen
  annimmt (Standard 8080; auf einer Synology z. B. 18080, wenn 8080 belegt ist).
- **Deaktivieren …** – trennt den Tunnel. Routen über dieses Gateway sind
  dann nicht erreichbar. Das Gateway steht danach unten auf der Seite unter
  „Deaktivierte Gateways“; dort schaltest du es mit „Aktivieren“ wieder ein.
- **Gateway entfernen …** – zeigt, welche Routen dadurch abgeschaltet werden,
  und will zur Sicherheit die Tunnel-IP des Gateways. Die Routen bleiben
  erhalten (deaktiviert) und lassen sich später auf ein anderes Gateway umlenken.

**Prüfen:** Nach „Name und Gruppe ändern …“ steht der neue Name in der Karte
und in der Liste der Gateways.

### Gateway-Sicherheit: das Abzeichen „ohne PSK“

Ein PresharedKey (PSK) ist ein zusätzlicher WireGuard-Schlüssel, den Server
und Gateway teilen – er schützt den Tunnel auch gegen künftige
Quantencomputer. Neue Gateways bekommen ihn bei der Einrichtung. Gateways, die
mit einer älteren GateControl-Version eingerichtet wurden, haben oft keinen;
seit GateControl das anzeigt, steht im Kopf ihrer Seite das Abzeichen
**„ohne PSK“** und unter „Gerät & Software“ bei „PresharedKey“ „fehlt“. Der
Tunnel funktioniert trotzdem; GateControl ändert daran von sich aus nichts.

So rüstest du den PSK nach: Klicke auf das Abzeichen „ohne PSK“ (oder auf
„PresharedKey nachrüsten …“ neben „fehlt“). Das öffnet direkt „Schlüssel
erneuern“ (siehe oben). Bei einem aktuellen Gateway bestätigst du nur – es
holt Schlüssel und PSK selbst ab, ohne neue Einrichtung. Ist das Gateway zu
alt dafür, aktualisiere es zuerst ([Kapitel 6](06-gateway-aktualisieren.md))
und klicke dann noch einmal. Danach verschwindet das Abzeichen.

Gilt das auch für Gateways in einem Pool? Ja, jedes Gateway hat seinen eigenen
Schlüssel; erneuere sie nacheinander. Während ein Gateway neu startet,
springt im Pool wie bei jedem kurzen Ausfall die Reserve ein, wenn es länger
als die eingestellte Schwelle dauert. Für Geräte wie Handys und Laptops gibt
es den Hinweis „ohne PresharedKey“ auf der Seite „Peers / Clients“; Geräte
mit GateControl-App bekommen ihren PSK beim Start des Servers automatisch.

## 3.8 Versionen und Handbuch

Wie bei einem Plugin hat auch jedes Gateway seine Versionen und sein Handbuch.
Klicke im Gateway oben rechts auf „Mehr“:

- **Versionen** – jede Gateway-Version mit ihren Änderungen, die neueste
  oben. Die Version, die auf diesem Gateway läuft, ist mit **„Installiert“**
  markiert; jede neuere mit **„Neuer“**. Gibt es ein Update, steht darüber,
  wie viele Versionen es bringt. Zuerst siehst du die neuesten (und alles bis
  zur installierten); **„Ältere anzeigen“** holt jeweils zehn weitere dazu,
  „Ältere ausblenden“ klappt sie wieder ein. „Was ist neu?“ neben „Update
  auf … verfügbar“ im „Zustand“ und der Link „Gateway-Versionen“ in den
  Hinweisen „braucht ein neueres Gateway/Image“ führen ebenfalls hierher.
- **Handbuch** – die Kapitel 3 bis 7 dieses Handbuchs direkt in GateControl,
  mit Inhaltsverzeichnis. Es kommt mit GateControl mit und braucht kein
  Internet. Die Links „Anleitung“ der Gateways-Seite und die Anleitungs-Links
  des Assistenten öffnen es (in einem neuen Tab) gleich beim passenden Abschnitt.

Die Versionsliste lädt GateControl von GitHub (höchstens alle 6 Stunden) und
merkt sie sich. Erreicht dein Server GitHub gerade nicht, siehst du den
zuletzt geladenen Stand mit einem Hinweis – oder, falls er noch nie geladen
wurde, einen Link zu den Versionen auf GitHub.

**Prüfen:** „Mehr“ → „Versionen“ zeigt bei der Version deines Gateways
„Installiert“.


## 3.9 Container-Gateways (CON10ER)

[CON10ER](https://github.com/CallMeTechie/CON10ER) verwaltet Container auf
eigenen Hosts und kann GateControl als öffentlichen Eingang nutzen. Dafür
startet CON10ER auf jedem Host ein schlankes **Container-Gateway** und legt
dessen Routen selbst an. Du richtest dafür in GateControl nur einen Zugang ein:

1. Öffne „Benutzer“, wähle dein Konto, Reiter „Geräte & Zugänge“, und klicke
   auf „API-Zugang erstellen“ (braucht die Lizenzfunktion für API-Tokens).
2. Wähle das Recht **„CON10ER-Integration“** und sonst nichts.
3. Trage den angezeigten Schlüssel (`gc_…`) in CON10ER ein. Beim ersten
   Kontakt bindet sich der Schlüssel an diese eine CON10ER-Installation; eine
   andere Installation kann ihn danach nicht mehr benutzen.

Alles Weitere erledigt CON10ER: Gateway anlegen, koppeln, Routen abgleichen.

**So erkennst du sie:**

- Auf der Seite „Gateways“ tragen sie das Abzeichen **„CON10ER-Container“**
  mit dem Verbindungsweg (Tunnel, Direkt oder Lokal). Die Heimnetz-Reiter
  (DHCP, WLAN, Funk, Kameras, Notleitung …) und der Update-Knopf fehlen dort:
  die Version bestimmt CON10ER.
- Ihre Routen stehen auf der Seite „Routen“ als eigene Karten mit dem Hinweis
  **„in CON10ER verwaltet“**. Sie gehören zu keiner Domain-Zone.

**Was du in GateControl ändern kannst:** den Schutz – Routen-Login, WAF,
IP- und Länderfilter, Rate-Limit, Bot-Blocker, mTLS und Header. Klicke dazu
auf der Karte auf „Schutz einstellen“.

**Was gesperrt ist:** Domain, Ziel, Typ, Ports, Ein/Aus und „Aus dem Internet
erreichbar“. Das stellst du in CON10ER ein; GateControl lehnt eine Änderung mit
dem Hinweis „Dieses Feld wird in CON10ER verwaltet“ ab.

**Verbindungswege:**

| Weg | Wann | Was GateControl tut |
|---|---|---|
| Tunnel | Heimserver ohne feste IP | WireGuard wie beim Home-Gateway |
| Direkt | Server mit fester IP | verbindet sich per mTLS auf einen Port des Hosts (Standard 8443); dafür hat GateControl eine eigene Gateway-CA |
| Lokal | GateControl läuft auf demselben Host | spricht das Gateway direkt im Docker-Netz `con10er-gc` an |

Die Domain einer CON10ER-Route muss selbst auf deinen GateControl-Server zeigen
(A/AAAA-Eintrag) **oder** einen TXT-Eintrag
`_gatecontrol-challenge.<domain>` mit `gc-verify=<Installations-ID>` haben. Die
Hauptdomain muss dafür nicht in GateControl hinterlegt sein.

**Prüfen:** Auf „Gateways“ steht beim Gateway „CON10ER-Container“, und die
Routen zeigen „in CON10ER verwaltet“.

Weiter mit [Kapitel 4: Edge-Plugins und Smart Home](04-edge-und-smart-home.md).
