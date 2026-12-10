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

- Ein Gateway mit Version **1.54.0** oder neuer. Im Reiter **„Notleitung“**
  steht unter „Was dieses Gateway kann“, ob es auf deiner Plattform geht
  (Selbsttest des Gateways).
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

1. „Gateways“ → dein Gateway → Reiter **„Notleitung“**.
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
„Notleitung“ („Volumen (Monat)“, „Heute“).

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

Ob es geht, zeigt der **Selbsttest** des Gateways im Reiter „Notleitung“. Die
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

## Testen: So prüfst du, ob es funktioniert

**Kurztest ohne Ausfall:** Reiter „Notleitung“ → **„Jetzt testen“**. Erwartet:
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
