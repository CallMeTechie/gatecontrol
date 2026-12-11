# 8. Notleitung (Ersatz-Internet über LTE/5G)

[← FAQ und Fehlerbehebung](07-faq.md) · [Inhaltsverzeichnis](README.md)

## Was ist das? Für wen?

Fällt das Internet zu Hause aus, verliert ein Gateway normalerweise die
Verbindung zum GateControl-Server. Dann kommen keine Alarme mehr an: kein
WLAN-Wächter, keine Kamera-Meldung, kein „Gateway offline“ zur rechten Zeit.

Die **Notleitung** ändert das. Ein zweiter Router mit SIM-Karte (LTE oder 5G)
steht als **Ersatzrouter** im Heimnetz. Fällt das Festnetz aus, schickt das
Gateway seine Verbindung zum Server über diesen Router. Tunnel, Heartbeat und
Alarme laufen weiter. Kommt das Festnetz zurück, schaltet das Gateway von
selbst zurück.

Wichtig zu wissen:

- Es geht **nur um den Weg der Gateways zum Server**. Fernseher, Handys und
  andere Geräte im Haus nutzen weiter den Heimrouter. Sie haben bei einem
  Ausfall also weiter kein Internet. (Das „Haus-Failover“ für ausgewählte
  Geräte ist ein späterer Schritt.)
- Jeder LTE- oder 5G-Router mit einem LAN-Anschluss passt. GateControl braucht
  keinen bestimmten Hersteller und keinen Zugang zur Oberfläche des Routers.
- Die Funktion ist **standardmäßig aus**. Du schaltest sie je Gateway ein.
- Mit einem Gateway geht es genauso wie mit mehreren. Jedes Gateway hat seine
  eigene Notleitung über denselben Ersatzrouter.

**Für wen?** Für alle, die sich auf Meldungen aus dem Haus verlassen: Hausalarm
mit dem WLAN-Wächter, Kameras, Rauchmelder über Funk, Ferienwohnungen, Häuser,
in denen oft niemand ist. Wer GateControl nur für den Fernzugriff nutzt,
braucht sie meist nicht.

## Voraussetzungen

- Ein Gateway mit Version **1.54.0** oder neuer. Im Reiter **„Notleitung & DHCP“**
  steht unter „Was dieses Gateway kann“, ob es auf deiner Plattform geht
  (Selbsttest des Gateways, siehe [Was mein Gateway kann](#was-mein-gateway-kann-selbsttest)).
- Ein **LTE- oder 5G-Router** mit mindestens einem LAN-Anschluss, bei dem du in
  der Oberfläche einstellen kannst:
  - eine **feste LAN-Adresse** des Routers,
  - **DHCP-Server aus**,
  - **WLAN aus** (empfohlen).
- Eine **SIM-Karte mit Datenvolumen**. Eine günstige Daten-SIM reicht (siehe
  [Datenverbrauch und Kosten](#datenverbrauch-und-kosten)).
- Ein **freier Anschluss am Switch** (oder am Heimrouter) und ein Netzwerkkabel.
- Empfohlen: eine **USV** für Switch, Ersatzrouter und Gateway (siehe
  [Grenzen](#grenzen)).

Das Gateway braucht **keine neuen Rechte**. Es nutzt dieselben wie für den
Tunnel (`NET_ADMIN`). An der Compose-Datei änderst du nichts.

## Aufbau-Skizze

```text
                       GateControl-Server (im Internet)
                          ▲                      ▲
            normaler Weg  │                      │  Notleitung (nur bei Ausfall)
                          │                      │
                 ┌────────┴───────┐     ┌────────┴────────┐
                 │   Festnetz     │     │ Mobilfunk LTE/5G │
                 └────────┬───────┘     └────────┬────────┘
                          │                      │
                 ┌────────┴───────┐     ┌────────┴────────┐
                 │  Heimrouter    │     │  Ersatzrouter    │
                 │  (wie bisher)  │     │  DHCP aus,       │
                 │                │     │  WLAN aus,       │
                 │                │     │  feste Adresse   │
                 └────────┬───────┘     └────────┬────────┘
                          │   Kabel              │   Kabel
        ══════════════════╧══════════════════════╧════════════  Heimnetz-Switch
                │                     │                    │
         ┌──────┴──────┐       ┌──────┴──────┐      ┌──────┴──────┐
         │  Gateway 1  │       │  Gateway 2  │      │ alle anderen │
         │ 2. Adresse  │       │ 2. Adresse  │      │   Geräte     │
         │ im Netz des │       │ (optional)  │      │ (unverändert)│
         │ Ersatzrouters│      │             │      │              │
         └─────────────┘       └─────────────┘      └─────────────┘
```

Der Ersatzrouter hängt mit einem **eigenen Adressbereich** im selben Kabelnetz
wie der Heimrouter. Jedes Gateway bekommt eine **zweite Adresse** in diesem
Bereich, auf seiner vorhandenen Netzwerkschnittstelle. Andere Geräte merken
davon nichts, weil der Ersatzrouter kein DHCP macht.

## Schritt-für-Schritt-Einrichtung

### 8.1 Adressbereich für den Ersatzrouter wählen

Der Ersatzrouter bekommt einen **eigenen Adressbereich**, der in deinem
Heimnetz noch nicht vorkommt. Beispiel: Dein Heimnetz nutzt `192.168.X.0/24`
(X steht für die Zahl deines Heimnetzes). Dann nimm für den Ersatzrouter einen
anderen Bereich, etwa `192.168.Y.0/24` mit einer anderen Zahl Y oder einen
Bereich aus `10.…`.

In diesem Kapitel steht als Beispiel **`192.0.2.1`** für den Ersatzrouter.
Das ist eine Beispieladresse aus dem Dokumentationsbereich. Setze überall
deine eigene ein.

### 8.2 Ersatzrouter vorbereiten (noch nicht ans Heimnetz)

Mach das **bevor** der Router ans Heimnetz kommt. Sonst verteilt er eventuell
eigene Adressen an deine Geräte.

1. SIM-Karte einlegen, Router einschalten.
2. Einen Laptop **per Kabel direkt** an den LAN-Anschluss des Routers stecken
   (nicht ans Heimnetz). Die Oberfläche des Routers im Browser öffnen
   (Adresse und Passwort stehen meist auf dem Aufkleber).
3. **Admin-Passwort ändern.** Die Oberfläche ist später im Heimnetz sichtbar.
4. **Mobilfunk prüfen:** Der Router hat Internet (Seite „Status“ oder
   „Mobilfunk“). Notfalls PIN der SIM und APN eintragen.
5. **LAN-Adresse fest einstellen**, z. B. `192.0.2.1`, Netzmaske
   `255.255.255.0` (Präfix 24). Speichern. Danach erreichst du die Oberfläche
   nur noch unter dieser Adresse (gib dem Laptop eine Adresse aus dem Bereich,
   z. B. `192.0.2.10`, oder verbinde ihn neu).
6. **DHCP-Server ausschalten.** Das ist der wichtigste Schritt.
7. **WLAN ausschalten** (2,4 GHz und 5 GHz). Ein WLAN des Ersatzrouters
   braucht niemand, und ein Störsender könnte es ohnehin stören.
8. Optional: Cloud-Dienste, automatische Firmware-Updates über Mobilfunk und
   Fernwartung des Herstellers ausschalten. Das spart Datenvolumen.
9. Router neu starten und prüfen, dass DHCP aus geblieben ist.

**Beispiele für gängige Geräte** (Menünamen können abweichen):

| Gerätetyp | Feste Adresse | DHCP aus | WLAN aus |
|---|---|---|---|
| Router mit OpenWrt-Oberfläche (LuCI) | „Netzwerk“ → „Schnittstellen“ → „LAN“ → „Bearbeiten“ → IPv4-Adresse | im selben Dialog Reiter „DHCP-Server“ → „Schnittstelle ignorieren“ | „Netzwerk“ → „WLAN“ → „Deaktivieren“ |
| Typischer LTE-Router mit eigener Oberfläche | „Netzwerk“ / „LAN-Einstellungen“ → „LAN-IP-Adresse“ | „LAN-Einstellungen“ → „DHCP-Server“ → aus | „WLAN“ / „Wireless“ → aus |
| 5G-Router mit App-Steuerung | in der App unter „Netzwerk“ / „LAN“ (oft nur in der Weboberfläche) | „DHCP“ → aus (fehlt die Option: siehe unten) | „WLAN“ → aus |
| Kombi-Router (DSL/Kabel mit LTE-Steckplatz) | nicht nötig – solche Geräte machen das Umschalten selbst | – | – |

**Lässt sich DHCP nicht abschalten?** Dann diesen Router **nicht** an den
Switch hängen – er würde deinen Geräten falsche Adressen geben. Die Notleitung
nutzt in dieser Version nur den Anschluss am Heimnetz-Switch (die
Netzwerkschnittstelle, die das Gateway ohnehin hat). Der Anschluss an einem
zweiten Netzwerkport oder USB-Adapter des Gateways ist für einen späteren
Schritt vorgesehen. Nimm bis dahin einen Router, bei dem DHCP abschaltbar ist.

**Nicht per WLAN anbinden.** Hängt der Ersatzrouter per WLAN am Heimnetz,
stört ein Deauth-Angriff oder Störsender auch die Notleitung.

### 8.3 Ersatzrouter ans Heimnetz anschließen

1. Netzwerkkabel vom LAN-Anschluss des Ersatzrouters zum **Switch** des
   Heimnetzes (oder zu einem freien LAN-Anschluss des Heimrouters).
2. Kurz prüfen: Ein Handy im WLAN des Heimnetzes bekommt weiter eine Adresse
   aus deinem Heimnetz (nicht aus dem Bereich des Ersatzrouters).

**Prüfen:** Der Heimrouter zeigt das neue Gerät nicht als DHCP-Gerät an, und
deine anderen Geräte haben wie gewohnt Internet.

### 8.4 Notleitung in GateControl einschalten

1. „Gateways“ → dein Gateway → Reiter **„Notleitung & DHCP“**.
2. Unter **„Was dieses Gateway kann“** muss „Ersatzleitung für den eigenen
   Tunnel“ mit Haken stehen. Steht dort ein Grund, lies
   [Fehlersuche](#fehlersuche).
3. Karte **„Einstellungen“**:
   - **Adresse des Ersatzrouters:** die feste Adresse aus Schritt 8.2, z. B.
     `192.0.2.1`.
   - **Netzpräfix:** meist `24`.
   - **Eigene Adresse dieses Gateways:** leer lassen. GateControl vergibt eine
     freie Adresse im Bereich des Ersatzrouters (von oben gezählt, z. B. die
     vorletzte). Bei mehreren Gateways bekommt jedes eine eigene.
   - **Testintervall:** 30 Minuten (Standard).
   - **Datenlimit:** 500 MB im Monat (Standard). `0` heißt ohne Limit.
4. **„Speichern“**.
5. Schalter **„Ersatzleitung verwenden“** an.
6. **„Jetzt testen“**. Nach etwa 10 bis 20 Sekunden steht unter „Letzter Test“
   z. B. „14:30 · ok · 410 ms“ und oben das grüne Abzeichen **„Notleitung
   bereit“**.

Für jedes weitere Gateway wiederholst du Schritt 8.4. Die Adressen stehen nur
in diesen Einstellungen. In Meldungen, Listen und im Protokoll erscheinen sie
nie.

**Prüfen:** In der Gateway-Liste trägt die Karte das Abzeichen „Notleitung
bereit“.

### 8.5 Benachrichtigungen einstellen

Die Meldungen der Notleitung stehen in der Benachrichtigungszentrale im Thema
**„Netzwerk“** (nur Admins):

| Zeile | Meldungen | Standard |
|---|---|---|
| „Internet ausgefallen – Notleitung aktiv / wieder normal“ | „Internet ausgefallen – Notleitung aktiv“, danach still „Internet wieder normal“ | hoch, Entwarnung stumm |
| „Notleitung ausgefallen, Leitung instabil, Datenvolumen“ | „Notleitung ausgefallen“ (2 Tests in Folge), „Leitung instabil“, „80 % des Datenvolumens“, „Datenlimit erreicht“ | normal |

Ändern kannst du Empfänger, Priorität und E-Mail unter „Benachrichtigungen“ →
„Regeln“.

## Was passiert bei einem Ausfall?

| Zeit | Was passiert |
|---|---|
| t = 0 | Das Festnetz fällt aus (Störung beim Anbieter, Kabel getrennt, Heimrouter aus). |
| 0 – 30 s | Jedes Gateway prüft alle 10 s, ob es den Server über den Heimrouter erreicht. Nach dem **dritten Fehlschlag** fragt es über den Ersatzrouter nach (Gegenprobe). |
| ≈ 35 s | Gegenprobe gelungen: Das Gateway **schaltet um**. Nur der Weg zum Server (Server-Adresse und Tunnel-Endpunkt) geht jetzt über den Ersatzrouter. Der Tunnel steht nach spätestens 25 s wieder. Kein „Gateway offline“, kein Pool-Wechsel. |
| ≈ 40 s | Meldung **„Internet ausgefallen – Notleitung aktiv“** mit Ursache („Heimrouter antwortet nicht“ oder „Router erreichbar, Anbieter gestört“) und Volumen. Schalten mehrere Gateways um, wird dieselbe Meldung aktualisiert. |
| während des Ausfalls | Heartbeat, Alarme und Steuerung laufen. Speedtest, Zwischenspeicher und Druckaufträge pausieren. Der Datenzähler läuft. |
| Rückweg | Das Gateway prüft weiter alle 10 s den Festnetz-Weg. Erst wenn er **3 Minuten ohne Unterbrechung** geht, schaltet es zurück. |
| danach | Stille Meldung **„Internet wieder normal“**: „Die Notleitung war 46 Min. aktiv und hat 112 MB verbraucht.“ (Beispielwerte) |

**Ist der Server selbst weg** (auch über den Ersatzrouter nicht erreichbar),
schaltet das Gateway nicht um. Das steht als „Server auf beiden Wegen weg“ im
Ereignisprotokoll.

**Flackert das Festnetz**, schaltet das Gateway höchstens **4-mal pro Stunde**.
Wäre das Zurückschalten der fünfte Wechsel, bleibt es auf der Notleitung und
meldet **„Leitung instabil“**. Es schaltet zurück, sobald wieder Wechsel frei
sind.

**Hausalarm:** Fällt das Festnetz mit dem **Heimrouter** aus (Router antwortet
nicht) und meldet der WLAN-Wächter innerhalb von **± 2 Minuten** einen Alarm
„mittel“, wird daraus **„hoch“**: „Alarm: Internet weg und WLAN gestört“. Diese
Meldung klingelt auch bei „Nicht stören“. Eine Störung nur beim Anbieter
(Router antwortet) stuft nicht hoch.

## Datenverbrauch und Kosten

Die Werte sind Schätzungen. Wie viel es wirklich ist, zeigt der Reiter
„Notleitung & DHCP“ („Volumen (Monat)“, „Heute“).

| Posten | Bereitschaft (Festnetz läuft) | Notbetrieb (je Tag) |
|---|---|---|
| Testlauf je Gateway (alle 30 Min., ≈ 8 KB) | ≈ 0,4 MB am Tag | – |
| Eigenverkehr des Ersatzrouters (Uhrzeit, Update-Prüfung) | 0,1 – 1 MB am Tag | 0,1 – 1 MB |
| Tunnel + Heartbeat + Berichte je Gateway | – | ≈ 11 MB |
| Alarme, Steuerung, Portal | – | 1 – 8 MB |
| **Beispiel: 1 Gateway** | **≈ 0,5 – 1,5 MB am Tag** | **≈ 12 – 20 MB** |
| **Beispiel: 3 Gateways** | **≈ 1,5 – 2,5 MB am Tag** | **≈ 35 – 45 MB** |

Greifst du während eines Ausfalls über GateControl auf Dienste im Heimnetz zu
(Fotos, Kameras im Browser, Dateien), kommt dieser Verkehr dazu.

**Datenlimit:** Standard 500 MB im Monat je Gateway. Bei 80 % kommt ein
Hinweis. Bei 100 % pausiert der Tunnel über die Notleitung. **Heartbeat und
Alarme laufen weiter**, sie sind klein. Das Limit beginnt am Monatsanfang neu.
Erhöhst du es, gilt das sofort.

**Kosten:** Eine Daten-SIM mit 1 bis 3 GB im Monat reicht für die meisten
Haushalte. Achte auf:

- keine Mindestumsätze oder Verfall bei wenig Nutzung (manche Prepaid-Karten
  werden nach Monaten ohne Aufladung gesperrt),
- ob der Tarif Datenverbindungen nach Volumen abrechnet oder drosselt,
- im Ausland: Roaming ausschalten.

## Grenzen

- **Störsender:** Ein Störsender kann auch den Mobilfunk stören. Dann hilft die
  Notleitung nicht. Der Server merkt dann nur, dass das Gateway weg ist
  („Gateway offline“).
- **Stromausfall ohne USV:** Ohne Strom laufen weder Switch noch Ersatzrouter
  noch Gateway. Hänge alle drei an eine USV. Der Ersatzrouter braucht meist nur
  wenige Watt.
- **Kein Video über LTE:** Kamera-Aufzeichnungen, Zwischenspeicher, Speedtests
  und Druckaufträge laufen im Notbetrieb nicht über die Notleitung. Live-Bilder
  über eine Route gehen zwar, kosten aber viel Volumen.
- **Nur die Gateways:** Andere Geräte im Haus haben bei einem Ausfall weiter
  kein Internet (späterer Schritt „Haus-Failover“).
- **Nur IPv4:** Die Notleitung gilt für IPv4. Server mit IPv6 erreicht das
  Gateway darüber nicht.
- **Kabel, kein WLAN:** Der Ersatzrouter muss per Kabel am Heimnetz hängen.
- **Wenn der Server umzieht:** Das Gateway merkt sich die Adressen des Servers
  (der Namensdienst des Heimrouters fällt beim Ausfall oft mit aus). Ändert
  sich die Adresse des Servers, lernt es die neue beim nächsten Festnetz-Betrieb.

## Plattformen

Ob es geht, zeigt der **Selbsttest** des Gateways im Reiter „Notleitung & DHCP“. Die
Tabelle sagt, was zu erwarten ist.

| Plattform | Notleitung | Hinweise |
|---|---|---|
| **Raspberry Pi (Pi-Image)** | ja | Volle Kontrolle über das Image. Geeignet auch für den Pi 3B+. |
| **Linux mit Docker** (Debian, Ubuntu, VM im Bridge-Modus) | ja | Host-Netz wie für den Tunnel. Eine VM im NAT-Modus wird schon heute nicht unterstützt. |
| **Synology DSM 7.2** | wahrscheinlich | Die zweite Adresse ist erprobt. Policy-Routing auf DSM ist ungeprüft – der Selbsttest entscheidet. Die DSM-Firewall darf Verkehr vom Bereich des Ersatzrouters nicht sperren. Mit Open vSwitch liegt die Adresse auf `ovs_eth0`. |
| **Proxmox LXC** (nativer Installer) | wahrscheinlich | Die Proxmox-Firewall (IP-Filter am Netzwerkgerät des Containers) kann die zweite Adresse blocken. Dann im Container-Netz „IP-Filter“ aus oder die Adresse freigeben. |
| **Proxmox VM / andere Hypervisoren** | wie Linux | Nur im Bridge-Modus. |
| QNAP, Unraid | ohne Zusage | Nur der Selbsttest entscheidet. |
| Docker Desktop (Windows, macOS) | nein | Kein echtes Host-Netz. |

Für Synology und Proxmox gibt es ein [Testprotokoll](../testprotokoll-notleitung.md),
mit dem du vorab prüfst, ob deine Plattform es kann.

## Was mein Gateway kann (Selbsttest)

Die Notleitung ist der erste Baustein. Später kann GateControl noch mehr im
Heimnetz übernehmen: die **Adressvergabe (DHCP)** und für ausgewählte Geräte
eine **Router-Adresse**, die bei einem Festnetz-Ausfall über den Ersatzrouter
weiterleitet („Haus-Failover“). Ob das auf deinem Gateway geht, hängt von der
Plattform ab: Raspberry Pi, NAS, Proxmox oder ein anderer Linux-Rechner bringen
unterschiedliche Kernel, Rechte und Firewalls mit.

Deshalb **prüft jedes Gateway selbst**, was bei ihm geht, und meldet es dem
Server. Du siehst das Ergebnis, bevor du etwas einschaltest. Eingeschaltet
wird dabei nichts: In dieser Version gibt es nur die Anzeige.

### Wo sehe ich das?

- „Gateways“ → dein Gateway → Reiter **„Notleitung & DHCP“** → Karte
  **„Was dieses Gateway kann“**. Dort steht jeder Baustein mit Ergebnis, Grund
  und Abhilfe, darunter „Wer vergibt heute Adressen?“, wann zuletzt geprüft
  wurde und der Knopf **„Erneut prüfen“**.
- Weiter unten im selben Reiter: **„Alle Gateways: was sie können“**. Die
  Tabelle zeigt alle Gateways, nach Heimnetz gruppiert. Sie ist die Grundlage
  für die spätere Verteilung der Rollen (wer DHCP macht, wer die Router-Adresse
  hält, wer Reserve ist).
- Die Karte **„DHCP“** im selben Reiter: Dort übernimmt ein Gateway die
  Adressvergabe im Heimnetz – mit Assistent ([Kapitel 9](09-adressvergabe-dhcp.md)).
  Die Zeile **„Feste Adresse im Heimnetz“** in „Was dieses Gateway kann“ ist die
  wichtigste Voraussetzung dafür. Mit zwei Gateways gibt es dort den
  Ausfallschutz (Zeile **„DHCP-Ausfallschutz“** im Selbsttest); das
  Haus-Failover kommt später.

### Wann prüft das Gateway?

- **Bei jedem Start**, also auch nach jedem Update (etwa 15 Sekunden nach dem
  Start, damit das Netz schon steht).
- Auf Knopfdruck mit **„Erneut prüfen“**. Das Gateway bekommt den Auftrag mit
  der nächsten Konfiguration (sofort) und prüft dann alles neu, auch die
  Notleitung. Das dauert meist unter 10 Sekunden. Nützlich, nachdem du etwas
  geändert hast, z. B. die compose-Datei oder einen Dienst auf dem NAS.

Der Knopf braucht Gateway-Version **1.55.0** oder neuer. Ältere Gateways zeigen
„Update nötig“.

### Was wird geprüft?

| Baustein | Was das Gateway prüft | Wofür später |
|---|---|---|
| **Ersatzleitung für den eigenen Tunnel** | Policy-Routing mit eigener Tabelle, Schnittstelle des Heimnetzes, Tunnel, Datenzähler (der Test aus Schritt 1) | Notleitung |
| **Weiterleiten mit NAT** | ob Weiterleiten (`ip_forward`) an ist oder sich einschalten ließe, Policy-Routing mit eigener Tabelle, MASQUERADE mit dem iptables des Gateways (sonst nftables), ob die Firewall des Hosts Weiterleiten sperrt | Haus-Failover: Geräte über den Ersatzrouter ins Internet bringen |
| **Schwebende Router-Adresse (VRRP)** | keepalived vorhanden, Recht `NET_RAW` (VRRP und „gratuitous ARP“), eine zusätzliche Adresse setzen und wieder löschen, Multicast für VRRP | eine Router-Adresse, die bei Ausfall eines Gateways zum anderen wandert |
| **DHCP-Server im Heimnetz** | Port 67 frei und öffnenbar, Broadcasts, Recht `NET_RAW`; ob der DHCP-Server (Kea) schon da ist | Adressvergabe im Heimnetz |
| **Wer vergibt heute Adressen?** | eine vorsichtige Anfrage an den DHCP-Server im Heimnetz (siehe unten) | Grundlage für die spätere Umstellung |

### Was ändert der Selbsttest? Nichts dauerhaft.

- **Prüfregeln und Prüfadressen** sind sofort wieder weg. Sie nutzen Adressen
  aus Bereichen, die nur für Dokumentation reserviert sind und in keinem
  Heimnetz vorkommen, und eine eigene Prüftabelle, die GateControl sonst nicht
  verwendet.
- Die Prüfkette für NAT wird **von keiner Kette angesprungen** und gleich
  wieder gelöscht. Fehlt die NAT-Tabelle, legt der Selbsttest sie **nicht** an
  (sie bliebe bis zum Neustart geladen), sondern nimmt eine eigene
  nftables-Prüftabelle und löscht sie danach.
- **Weiterleiten (`ip_forward`) wird nur gelesen**, nie gesetzt.
- Die zusätzliche Adresse gilt nur für das Gateway selbst (`scope host`) und
  ist nach Sekundenbruchteilen wieder weg. Es geht **kein VRRP-Paket** und kein
  ARP ins Netz.
- Port 67 wird nur kurz geöffnet. Anfragen von Geräten **beantwortet das
  Gateway nicht**, es vergibt keine Adresse.
- Jede Prüfung hat eine Zeitgrenze. Läuft sie ab oder wird das Gateway gerade
  beendet, nimmt es alles zurück, was die Prüfung schon gesetzt hatte. Auch nach
  einem Absturz räumt der nächste Start eventuelle Reste weg.
- **Die compose-Datei, das Pi-Image und der Proxmox-Installer bleiben
  unverändert.** Braucht ein Baustein mehr Rechte, sagt der Selbsttest genau
  das, statt es heimlich zu ändern.

### Was bedeuten die Ergebnisse?

| Anzeige | Bedeutung |
|---|---|
| ✓ **geht** | Auf diesem Gateway ist der Baustein möglich. Darunter steht, womit (z. B. „MASQUERADE mit iptables (legacy)“). |
| – **geht nicht** | Der Baustein ist hier nicht möglich. Darunter stehen der **Grund** und die **Abhilfe**. |
| ? **nicht prüfbar** | Der Selbsttest konnte es nicht feststellen, ohne etwas dauerhaft zu ändern oder Daten zu verschicken, die stören könnten. Grund und Abhilfe stehen darunter. |
| · **noch kein Ergebnis** | Das Gateway hat noch nichts gemeldet (gerade gestartet, offline oder zu alt). |

Die Zeile **„DHCP-Ausfallschutz“** beantwortet drei Fragen: HA-Hook von Kea
vorhanden? Partner erreichbar? Uhrzeit synchron? Mit nur einem Gateway
steht bei der schwebenden Router-Adresse außerdem „braucht ein zweites Gateway
im Heimnetz“: Eine Adresse, die zum anderen Gateway wandert, braucht eben ein
anderes Gateway.

### Wer vergibt heute Adressen?

Wenn GateControl später DHCP übernehmen soll, muss klar sein, wer das heute
tut, meist der Heimrouter. Das Gateway fragt dafür **einmal vorsichtig** nach:
Es schickt eine **DHCP-Informationsanfrage (DHCPINFORM)**. Mit ihr fragt ein
Gerät, das seine Adresse schon hat, nur nach Einstellungen. Ein DHCP-Server
antwortet darauf, **vergibt aber keine Adresse** und legt nichts an. Windows
Server erkennt fremde DHCP-Server auf dieselbe Weise.

| Anzeige | Bedeutung |
|---|---|
| **Heimrouter** | Der Heimrouter (Standard-Gateway) vergibt die Adressen. Der Normalfall. |
| **bitte ansehen** – „ein anderes Gerät (Hersteller)“ | Nicht der Heimrouter vergibt die Adressen, sondern z. B. ein NAS, ein Pi-hole oder ein zweiter Router. Der Hersteller kommt aus der MAC-Adresse. |
| **mehrere** | Mehr als ein DHCP-Server antwortet. Das führt zu falschen Adressen, z. B. wenn der Ersatzrouter nach einem Werksreset wieder DHCP macht. Schnell beheben (siehe 8.2). |
| **unbekannt** – „Keine Antwort“ | Niemand hat geantwortet. Manche Router beantworten diese Anfrage nicht. Das heißt nicht, dass es keinen DHCP-Server gibt. |
| „Nicht prüfbar: Port 68 gehört dem DHCP-Client …“ | Der Rechner holt sich seine eigene Adresse per DHCP. Dann fasst der Selbsttest den Port nicht an. Wer die Adressen vergibt, steht auch in der Oberfläche des Heimrouters. |

Die Adressen der DHCP-Server gehen nicht an den Server. Gemeldet wird nur, ob
es der Heimrouter ist, und der Hersteller.

### Typische Gründe je Plattform

#### Raspberry Pi (Pi-Image)

Das Pi-Image bringt alles mit: Rechte, keepalived, iptables, nftables. Meist
stehen alle Bausteine auf „geht“.

- **DHCP: „Port 67 ist belegt“** – auf dem Pi läuft ein DHCP-Dienst (z. B.
  Pi-hole mit DHCP oder dnsmasq). Erst ausschalten, wenn GateControl später DHCP
  übernehmen soll.
- **Pi 3B+:** Alles geht, aber das Netz hängt am USB-2-Bus. Als Reserve oder in
  einem Haushalt mit einem Gateway und wenigen Geräten ist das in Ordnung.

#### Synology DSM

- **DHCP: „Port 67 ist belegt“** – auf dem NAS läuft das Paket **„DHCP
  Server“** oder der DHCP-Server einer Netzwerkschnittstelle
  („Systemsteuerung“ → „Netzwerk“ → „Netzwerkschnittstelle“ → „Bearbeiten“).
  Nichts überstürzen: Erst ausschalten, wenn GateControl später DHCP übernimmt.
- **Weiterleiten: „Policy-Routing nicht verfügbar“** – ältere DSM-Kernel haben
  kein Policy-Routing. DSM aktualisieren. Geht es dann noch nicht, übernimmt ein
  anderes Gateway (z. B. ein Pi) diese Rolle.
- **Weiterleiten: „Die NAT-Tabelle fehlt“ / „MASQUERADE fehlt“** – DSM (Kernel
  4.4) kennt nur legacy-iptables. Das Gateway-Image bringt genau das mit. Läuft
  Container Manager, sind die NAT-Module meist geladen.
- **Weiterleiten: „ip_forward ist auf dem Host aus“** – mit Container Manager
  ist es meist an. Sonst in DSM unter „Aufgabenplaner“ eine Aufgabe „beim
  Hochfahren“ als root anlegen: `sysctl -w net.ipv4.ip_forward=1`.
- **Schwebende Router-Adresse:** Mit Open vSwitch liegt sie auf `ovs_eth0`;
  das erkennt das Gateway selbst. Die DSM-Firewall darf VRRP (Protokoll 112)
  zwischen den Gateways nicht sperren. Das lässt sich nur mit einem echten
  Wechsel prüfen und kommt ins [Testprotokoll](../testprotokoll-notleitung.md).
- **Rechte:** Fehlt `NET_RAW` oder `NET_BIND_SERVICE`, stammt die compose-Datei
  aus einer alten Vorlage. Im Container Manager das Projekt mit der aktuellen
  compose-Datei neu erstellen ([Kapitel 6](06-gateway-aktualisieren.md#63-synology-compose-datei-erneuern)).

#### Proxmox LXC (nativer Installer)

Das Gateway läuft im Container als root ohne Docker.

- **Schwebende Router-Adresse: „keepalived ist nicht installiert“** – der
  Installer bringt es nicht mit. Im Container `apt install keepalived`
  ausführen. Der Dienst bleibt aus, GateControl startet ihn erst mit einer
  späteren Version.
- **Hinweis „Proxmox: IP-Filter oder MAC-Filter“** – ist in der Firewall des
  Container-Netzwerkgeräts „IP-Filter“ an, blockt sie die schwebende Adresse.
  Ohne echten Wechsel lässt sich das nicht prüfen. Für die spätere Funktion
  „IP-Filter“ ausschalten oder die Adresse dort erlauben.
- **Weiterleiten: „NAT-Tabelle fehlt“, „MASQUERADE fehlt“ oder „noch nicht
  geladen“** – ein LXC-Container lädt keine Kernel-Module. Auf dem
  **Proxmox-Host** `modprobe iptable_nat nft_masq` ausführen und dauerhaft in
  `/etc/modules` eintragen, dann „Erneut prüfen“.
- **Weiterleiten: Hinweis „Weiterleiten ist noch aus“** – im LXC darf das
  Gateway `ip_forward` später selbst setzen. Nichts zu tun.

#### Proxmox VM, Linux mit Docker (Debian, Ubuntu, …)

- **DHCP: „Port 67 ist belegt“** – auf dem Rechner läuft schon ein DHCP-Dienst
  (z. B. `dnsmasq`, `isc-dhcp-server`, Pi-hole, ein Container mit DHCP). Beenden
  oder ein anderes Gateway für DHCP vorsehen.
- **Weiterleiten: Hinweis „FORWARD: DROP“** – Docker sperrt weitergeleitete
  Pakete standardmäßig. Die spätere Version trägt eigene Regeln dafür ein. Du
  musst nichts tun.
- **Hinweis „Virtuelle Maschine: Spoofing-Schutz“** – Hypervisoren (Proxmox-
  Firewall, VMware, Hyper-V) können VRRP und fremde MAC-/IP-Adressen blocken.
  Für die spätere Funktion dort „MAC-Adress-Spoofing“ bzw. „Promiscuous Mode“
  erlauben.
- **Eine VM im NAT-Modus** wird schon heute nicht unterstützt. Das Gateway
  braucht eine Bridge ins Heimnetz.

#### Andere (QNAP, Unraid, Docker Desktop)

Für QNAP und Unraid gibt es keine Zusage. Nur der Selbsttest entscheidet. Docker
Desktop (Windows, macOS) hat kein echtes Host-Netz und ist für Gateways
ungeeignet.

### Rechte in der compose-Datei

Die aktuelle Vorlage enthält schon alle Rechte, die die späteren Bausteine
brauchen. **Neue Rechte kommen nicht dazu.**

```yaml
    network_mode: host
    cap_drop:
      - ALL
    cap_add:
      - NET_ADMIN         # Tunnel, Adressen, Regeln
      - NET_BIND_SERVICE  # Ports unter 1024 (DHCP: 67)
      - NET_RAW           # VRRP, gratuitous ARP, DHCP
      - SETGID
      - SETUID
```

Meldet der Selbsttest „NET_RAW fehlt“ oder „NET_BIND_SERVICE fehlt“, ist die
compose-Datei älter. Nimm die aktuelle aus dem Assistenten bzw. aus
[Kapitel 6](06-gateway-aktualisieren.md) und erstelle den Container neu. Der
Selbsttest ändert die compose-Datei nie selbst.

### Einzelne Prüfungen abschalten

Wer eine Prüfung nicht laufen lassen will, schaltet sie über eine Variable in
der `gateway.env` (oder unter `environment:` in der compose-Datei) ab:

```sh
GC_SELFTEST_SKIP=dhcpServers        # nur die Anfrage „Wer vergibt Adressen?“
GC_SELFTEST_SKIP=vip,dhcp           # mehrere, durch Komma getrennt
GC_SELFTEST_SKIP=all                # alle neuen Prüfungen
```

Mögliche Namen: `routing`, `vip`, `dhcp`, `dhcpServers`. Die Prüfung der
Notleitung selbst lässt sich nicht abschalten. Abgeschaltete Prüfungen
erscheinen als „nicht prüfbar – abgeschaltet“.

### Fehlersuche beim Selbsttest

| Symptom | Ursache | Lösung |
|---|---|---|
| Alle neuen Bausteine „noch kein Ergebnis“, „Update nötig“ | Gateway älter als 1.55.0 | Gateway aktualisieren ([Kapitel 6](06-gateway-aktualisieren.md)). |
| „Das Gateway hat noch kein Ergebnis gemeldet“ | Gateway gerade gestartet oder offline | 30 Sekunden warten. Ist es offline, erst die Verbindung reparieren. |
| „Prüfung angefordert“ bleibt stehen | Gateway hat die Konfiguration noch nicht abgeholt | Gateway online? Reiter „Übersicht“ ansehen. Nach spätestens einer Minute holt es sie ab. |
| „Erneut prüfen“ ist ausgegraut | Prüfung läuft gerade oder Gateway zu alt | Kurz warten bzw. aktualisieren. |
| „nicht prüfbar – Zeit abgelaufen“ | Ein Befehl hing (z. B. eine stark belastete Firewall) | „Erneut prüfen“. Bleibt es dabei, das Protokoll ansehen (unten). |
| DHCP „geht nicht: Port 67 ist belegt“, obwohl du keinen DHCP-Dienst kennst | NAS-Paket, Pi-hole, dnsmasq eines anderen Containers im Host-Netz | Auf dem Rechner `ss -lunp \| grep ':67 '` zeigt, wer den Port hält. |
| „Wer vergibt heute Adressen?“ zeigt **mehrere** | zweiter DHCP-Server im Heimnetz | Den unerwünschten abschalten (häufig: Ersatzrouter nach Werksreset, siehe 8.2). |
| Ergebnis passt nicht zur Plattform | Ergebnis vom letzten Start | „Erneut prüfen“. |

**Protokoll des Gateways:** Jeder Lauf schreibt eine Zeile
`platform check: done` mit dem Ergebnis je Baustein:

```sh
docker compose logs gateway 2>&1 | grep "platform check"   # Docker (im Ordner der compose-Datei)
journalctl -u gatecontrol-gateway | grep "platform check"  # Proxmox LXC (nativ)
```

Auf Synology: Container Manager → „Container“ → Gateway-Container →
„Protokoll“ → nach `platform check` suchen.

Die Technik dahinter (jede Probe im Detail, Telemetrie-Felder) steht in
[feature-platform-check.md](../feature-platform-check.md). Zum Nachprüfen von
Hand auf Synology und Proxmox: [Testprotokoll](../testprotokoll-notleitung.md),
Schritte 9 bis 13.

## Testen: So prüfst du, ob es funktioniert

**Kurztest ohne Ausfall:** Reiter „Notleitung & DHCP“ → **„Jetzt testen“**. Erwartet:
„Letzter Test … · ok · … ms“, Abzeichen „Notleitung bereit“, im
Ereignisprotokoll eine Zeile „Test · ok“.

**Echter Test (dauert etwa 6 Minuten):**

1. Handy bereitlegen, Benachrichtigungen an.
2. Am **Heimrouter das Kabel zum Internet ziehen** (DSL-, Glasfaser- oder
   Kabelanschluss). Nicht den Switch, nicht das Gateway. Alternativ den
   Heimrouter ausschalten – dann ist die Ursache „Heimrouter antwortet nicht“.
3. Nach **etwa 40 Sekunden**: Meldung „Internet ausgefallen – Notleitung
   aktiv“. In der Gateway-Liste trägt das Gateway **„über LTE“**, darüber steht
   „Internet ausgefallen · Festnetz weg seit … · Notleitung aktiv seit …“.
4. Im Portal (über das Handy im Mobilfunk) ist das Gateway **online**.
5. Kabel wieder einstecken (bzw. Router einschalten und hochfahren lassen).
6. Nach **gut 3 Minuten** stabilem Festnetz: stille Meldung „Internet wieder
   normal“ mit Dauer und Volumen. Das Abzeichen wird wieder grün.

Im **Ereignisprotokoll** stehen danach „Auf Notleitung umgeschaltet“ und
„Zurück auf Festnetz“.

## Fehlersuche

| Symptom | Ursache | Lösung |
|---|---|---|
| „Was dieses Gateway kann“: „braucht Gateway-Version …“ | Gateway zu alt | Gateway aktualisieren ([Kapitel 6](06-gateway-aktualisieren.md)). |
| „nicht möglich: keine Berechtigung (NET_ADMIN fehlt)“ | Container ohne `NET_ADMIN` | Compose-Datei aus dem Assistenten verwenden (der Tunnel braucht das Recht ohnehin). |
| „nicht möglich: Policy-Routing nicht verfügbar“ | Kernel ohne `ip rule` (manche NAS) | Plattform-[Testprotokoll](../testprotokoll-notleitung.md) durchgehen und Ergebnis melden. Ausweg: Gateway auf einem Pi oder Linux-Rechner. |
| „nicht möglich: keine Schnittstelle im Heimnetz gefunden“ | Gateway nicht im Host-Netz | Container mit `network_mode: host` betreiben. |
| Test: „Ersatzrouter antwortet nicht“ | falsche Adresse, Kabel fehlt, Router aus, anderer Adressbereich | Adresse in den Einstellungen prüfen, Kabel und Strom prüfen, Laptop-Test aus 8.2 wiederholen. |
| Test: „Server über die Ersatzleitung nicht erreichbar“ | SIM ohne Daten, kein Netz, APN falsch, Volumen leer | Oberfläche des Ersatzrouters: Mobilfunk-Status, Volumen, APN. |
| Andere Geräte bekommen plötzlich fremde Adressen | DHCP des Ersatzrouters ist an (z. B. nach einem Werksreset) | Ersatzrouter vom Switch trennen, DHCP ausschalten (8.2). |
| „Leitung instabil“ | Festnetz bricht immer wieder ab | Anbieter oder Heimrouter prüfen. Das Gateway bleibt solange auf der Notleitung. |
| „Datenlimit erreicht“ | Viel Verkehr über die Notleitung | Limit erhöhen oder abwarten (neuer Monat). Alarme kommen trotzdem. |
| Bei Ausfall trotzdem „Gateway offline“ | Notleitung aus, Test fehlgeschlagen, Ersatzrouter ohne Strom, Störsender | Abzeichen und Ereignisprotokoll ansehen, USV prüfen. |
| Abzeichen bleibt „Notleitung: noch kein Test“ | Erster Test steht noch aus | „Jetzt testen“ drücken. |

## FAQ

### Brauche ich für jedes Gateway einen eigenen Ersatzrouter?

Nein. Ein Ersatzrouter reicht für alle Gateways im selben Heimnetz. Jedes
Gateway bekommt eine eigene Adresse in seinem Bereich.

### Kann der Heimrouter das nicht selbst?

Manche Router können eine LTE-Ersatzleitung selbst (z. B. per USB-Stick oder
eingebautem Modem). Dann ist die Notleitung von GateControl nicht nötig – das
ganze Haus hat dann Ersatz-Internet. Viele Router können es nicht oder nur
mit dem Zubehör des Anbieters.

### Mein Ersatzrouter kann DHCP nicht abschalten. Was jetzt?

Dann eignet er sich für diese Version nicht: Am Switch würde er deinen Geräten
Adressen geben. Der Anschluss an einem zweiten Netzwerkport oder einem
USB-Netzwerkadapter des Gateways (ohne Switch) kommt in einem späteren Schritt.
Bis dahin: einen Router wählen, bei dem DHCP abschaltbar ist – das können die
meisten.

### Kann ich ein Handy als Hotspot nehmen?

Nicht als Dauerlösung: Ein Handy bindet man per WLAN oder USB an, beides passt
nicht zur Notleitung (Kabel am Switch). Dazu kommen Akku, Updates und ein
Hotspot, der sich von selbst abschaltet. Ein günstiger LTE-Router ist
zuverlässiger.

### Läuft die Notleitung bei mir ständig und kostet Geld?

Nein. Im Normalbetrieb läuft nur der Testlauf (≈ 8 KB je Test). Erst bei einem
Ausfall geht der Weg zum Server über den Ersatzrouter.

### Sehen andere Geräte im Heimnetz den Ersatzrouter?

Seine Oberfläche ist im Heimnetz erreichbar, wenn man seine Adresse kennt.
Deshalb das Admin-Passwort ändern. Adressen verteilt er nicht (DHCP aus).

### Was passiert, wenn ich die Notleitung ausschalte?

Das Gateway entfernt alles, was es dafür gesetzt hat: zweite Adresse, Regeln,
Zähler. Das Heimnetz ist danach wie vorher.

### Wo steht die Technik dahinter?

In [feature-uplink-failover.md](../feature-uplink-failover.md) (Vertrag
Gateway ↔ Server, Ereignisse, Zustandsautomat, Routing-Regeln).

Weiter mit [Kapitel 9: Adressvergabe (DHCP) durch GateControl](09-adressvergabe-dhcp.md).
