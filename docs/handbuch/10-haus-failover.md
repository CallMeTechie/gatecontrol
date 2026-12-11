# 10. Haus-Failover

[← Adressvergabe (DHCP)](09-adressvergabe-dhcp.md) · [Inhaltsverzeichnis](README.md)

Mit dem **Haus-Failover** bleiben ausgewählte Geräte – etwa Kameras, Türgong
oder die Smart-Home-Zentrale – auch dann online, wenn das Festnetz ausfällt.
Dieses Kapitel erklärt, wie es funktioniert, was du dafür brauchst, wie du es
einrichtest, was bei einem Ausfall passiert und wie du es wieder ausschaltest.

> **Stand dieser Version:** eine schwebende Router-Adresse je Heimnetz – und
> optional eine zweite für die
> [Lastverteilung mit zwei Gateways](#lastverteilung-mit-zwei-gateways).
> Beides ist optional und standardmäßig aus.

## Was ist das? (in einfachen Worten)

Jedes Gerät im Heimnetz hat einen **Router** eingetragen: das Tor ins
Internet. Normalerweise ist das der Heimrouter. Fällt das Festnetz aus, ist
dieses Tor zu – auch wenn ein LTE-/5G-Router als Ersatz im Haus steht.

Mit der [Notleitung](08-notleitung.md) halten schon heute die **Gateways**
ihre Verbindung zum Server über den Ersatzrouter. Das Haus-Failover gibt
diese Möglichkeit an **ausgewählte Geräte** weiter:

1. Die ausgewählten Geräte bekommen per DHCP nicht den Heimrouter als Router,
   sondern eine **schwebende Router-Adresse** der Gateways (zum Beispiel
   `192.0.2.10`).
2. Das Gateway, das diese Adresse gerade hält, reicht den Verkehr der Geräte
   **im Normalbetrieb an den Heimrouter** weiter. Für die Geräte ändert sich
   nichts – Portfreigaben im Heimrouter gelten weiter.
3. **Fällt das Festnetz aus**, schaltet die Notleitung des Gateways um. Danach
   leitet es auch die ausgewählten Geräte über den Ersatzrouter ins Internet.
4. **Fällt das Gateway selbst aus**, übernimmt ein anderes Gateway die Adresse
   in wenigen Sekunden („schwebend“). Die Geräte merken davon nichts.

Alle anderen Geräte (Fernseher, Computer, Handys) bleiben beim Heimrouter und
sind bei einem Festnetz-Ausfall offline – so wie bisher. So bleibt das
Datenvolumen der SIM-Karte für das Wichtige.

Technisch: Die Gateways halten die Adresse mit VRRP (keepalived), leiten nur
den Verkehr der ausgewählten Geräte weiter und rechnen ihn im Notbetrieb
über den Ersatzrouter mit NAT um. Einzelheiten:
[feature-house-failover.md](../feature-house-failover.md).

## Voraussetzungen

| Was | Warum | Wo |
|---|---|---|
| **Notleitung** auf jedem Gateway, das die Adresse halten soll | ohne sie kein Weg über LTE | Reiter „Notleitung & DHCP“, [Kapitel 8](08-notleitung.md) |
| **Adressvergabe (DHCP) durch GateControl** läuft | nur so bekommen die Geräte die Router-Adresse | Karte „DHCP“, [Kapitel 9](09-adressvergabe-dhcp.md) |
| **feste Adresse** jedes beteiligten Gateways | die Partner finden sich über ihre LAN-Adressen | wie in Kapitel 9 |
| **feste Adressen der Geräte** | die Weiterleitung gilt je Gerät | wird beim Speichern als Reservierung angelegt, wenn noch keine da ist |
| Selbsttest „**Weiterleiten mit NAT**“ und „**Schwebende Router-Adresse**“ grün | sonst kann die Plattform es nicht | Karte „Was dieses Gateway kann“ |
| **DNS-Filter** auf mindestens einem der Gateways an | er beantwortet die DNS-Fragen der Geräte – auch im Notbetrieb – und liefert ihnen nur IPv4 | Reiter „Funktionen“ |
| Gateway-Version mit Haus-Failover | Fähigkeit `house-failover` | Update, [Kapitel 6](06-gateway-aktualisieren.md) |

Es kommen **keine neuen Rechte** für die Gateways dazu und keine neuen Ports
nach außen. Die Compose-Datei enthält schon alles (`NET_ADMIN`, `NET_RAW`,
`SETUID`, `SETGID`).

**Ein oder mehrere Gateways?** Es geht schon mit einem. Dann gilt aber: Fällt
dieses eine Gateway aus, haben die ausgewählten Geräte kein Internet, obwohl der
Heimrouter läuft. Mit einem **zweiten Gateway** übernimmt das andere die
Adresse in etwa 3–4 Sekunden.

**Zwischen den Gateways** muss VRRP durchkommen (IP-Protokoll 112, Unicast von
Gateway zu Gateway). Eine Firewall auf dem Gateway-Rechner (zum Beispiel die
DSM-Firewall oder die Proxmox-Firewall) muss das erlauben – siehe
[Testprotokoll](../testprotokoll-notleitung.md), Schritt 12.

## Welche Geräte eignen sich?

**Gut geeignet** – wenig Daten, aber wichtig bei einem Ausfall:

- Kameras, die Alarme oder Bewegungsbilder melden (ohne dauerndes Hochladen
  in eine Cloud)
- Türgong und Türklingel mit App
- Smart-Home-Zentrale, Alarmanlage, Rauchmelder-Basis
- Heizungssteuerung, Wallbox-Steuerung
- ein Notfall-Tablet oder Notfall-Handy

**Nicht geeignet** – viel Datenverkehr, schnell ist das Volumen weg:

- Fernseher, Streaming-Sticks, Spielkonsolen
- Computer mit großen Downloads oder Backups
- Kameras mit **dauerndem Cloud-Upload** (die Karte zeigt „viel Volumen“)

Die Geräteliste kommt aus dem **Netzwerk-Wächter**. GateControl schlägt
passende Geräte vor („geeignet“) und warnt bei Video-Geräten („nicht
empfohlen“). **Gäste** sind ausgeblendet und nicht wählbar – erst „Gäste
zeigen“ und „Gäste wählbar machen“ ändern das.

## Einrichtung Schritt für Schritt

Öffne eines der Gateways, Reiter **„Notleitung & DHCP“**, Karte
**„Haus-Failover“** → **„Einrichten …“**. Die Einstellungen gelten für das
ganze Heimnetz – egal, über welches Gateway du sie öffnest.

### 10.1 Router-Adresse wählen

Die schwebende Router-Adresse muss

- im Heimnetz liegen (gleiches Netz wie der Heimrouter),
- **außerhalb des DHCP-Bereichs** liegen (sonst könnte DHCP sie einem Gerät
  geben),
- **frei** sein – kein Gerät, keine Reservierung, keine Lease, kein Gateway,
  nicht der Heimrouter.

GateControl schlägt eine freie Adresse oben im Netz vor („Vorschlag
übernehmen“). Ein Beispiel: Heimnetz `192.0.2.0/24`, DHCP-Bereich `.100` bis
`.199` → Router-Adresse `192.0.2.10` oder `192.0.2.254`. Gibst du eine belegte
Adresse ein, sagt die Karte sofort, warum sie nicht geht.

### 10.2 Gateways und Rollen

- **Hauptgateway** (Priorität 150): hält die Adresse, wenn alle gleichzeitig
  starten. Wähle das kräftigste Gateway mit echtem Gigabit (zum Beispiel ein
  NAS).
- **Reserve** (Priorität 100, weitere 50 und 25): übernimmt, wenn das
  Hauptgateway ausfällt.

Wählbar sind nur Gateways, bei denen der Selbsttest „Weiterleiten mit NAT“ und
„Schwebende Router-Adresse“ bestanden hat, die eine feste Adresse haben und
deren Notleitung eingeschaltet ist. Die anderen stehen ausgegraut in der Liste,
mit dem Grund (zum Beispiel „Notleitung aus“).

> Ein Gateway mit schwacher Hardware (etwa ein Pi mit USB-2-Netz) ist als
> Reserve gut aufgehoben.

### 10.3 Geräte auswählen

Hake die Geräte an, die bei einem Ausfall über LTE gehen sollen. Jedes
gewählte Gerät behält seine Adresse: Hat es noch keine Reservierung im DHCP,
bekommt es eine mit seiner jetzigen Adresse.

### 10.4 Datenvolumen der Geräte

Unter „Datenvolumen der Geräte über LTE“ stellst du ein:

| Einstellung | Standard | Bedeutung |
|---|---|---|
| Grenze im Monat | 2048 MB | danach werden die Geräte über LTE gesperrt |
| Grenze am Tag | 300 MB | dasselbe je Tag |
| Drosselung je Gerät | 2048 kbit/s | je Richtung, nur über LTE |

Mehr dazu unter [Datenverbrauch](#datenverbrauch).

### 10.5 Speichern und einschalten

„Speichern“ prüft alles. Der Abschnitt **„Vor dem Einschalten“** zeigt mit
Haken, was fertig ist: DHCP durch GateControl, Gateways, Router-Adresse,
Geräte, DNS-Filter. Sind alle grün, geht **„Einschalten“**.

Danach:

1. Die Gateways richten die Router-Adresse ein (innerhalb von etwa 10–30
   Sekunden). Die Karte zeigt, welches Gateway sie hält.
2. Die ausgewählten Geräte bekommen die Router-Adresse bei ihrer **nächsten
   Lease-Verlängerung** – spätestens nach der halben Lease-Zeit (bei
   bekannten Geräten mit 3 Tagen Lease also nach etwa 36 Stunden).
   **Schneller:** das Gerät kurz vom WLAN trennen oder neu starten.

### 10.6 Prüfen

- Auf einem gewählten Gerät nachsehen: Router (Gateway) = die Router-Adresse,
  DNS = die Adresse des Gateways.
- Karte „Haus-Failover“: „Hält die Adresse“ zeigt ein Gateway, „Weg der
  Geräte“ zeigt „Festnetz (Heimrouter)“.
- Wer ganz sicher gehen will: einen Ausfall üben – wie in
  [Kapitel 8](08-notleitung.md) beschrieben das Kabel zwischen Heimrouter und
  Anschluss ziehen. Nach etwa 35–40 Sekunden zeigt die Karte „über LTE“, und
  das Gerät ist weiter erreichbar.

## Was passiert bei einem Ausfall?

### Das Festnetz fällt aus

| Zeit | Was passiert |
|---|---|
| t = 0 | Festnetz weg (Störung beim Anbieter, Kabel, Heimrouter aus) |
| 0 – 30 s | Jedes Gateway prüft den Server über den Heimrouter alle 10 s, dann die Gegenprobe über die Ersatzleitung |
| ≈ 35 s | Die Notleitung der Gateways ist aktiv: Tunnel, Heartbeat und Alarme laufen über LTE |
| ≈ 35–40 s | Das Gateway mit der Router-Adresse leitet die ausgewählten Geräte über den Ersatzrouter (höchstens 5 s nach seiner Notleitung) |
| ≈ 40 s | Meldung **„Haus-Failover aktiv über LTE“** (Thema Netzwerk), dazu wie bisher „Internet ausgefallen – Notleitung aktiv“ |

Laufende Verbindungen der Geräte brechen beim Umschalten einmal ab und bauen
sich neu auf (das Gateway „vergisst“ sie bewusst, damit nichts hängen bleibt).
Geräte, die nicht ausgewählt sind, bleiben offline.

### Das Festnetz kommt zurück

Ist das Festnetz **3 Minuten stabil**, schaltet die Notleitung zurück. Wenige
Sekunden danach gehen auch die ausgewählten Geräte wieder über den Heimrouter.
Es kommt eine stille Meldung **„Haus-Failover wieder normal“** mit der Dauer.

### Ein Gateway fällt aus

| Zeit | Was passiert |
|---|---|
| t = 0 | Das Gateway mit der Router-Adresse ist weg (Strom, Update, Absturz) |
| ≈ 3–4 s | Ein anderes Gateway übernimmt die Adresse und meldet sich im Heimnetz |
| ≈ 5 s | Die Geräte gehen über das neue Gateway – auch im Notbetrieb über LTE |
| kurz danach | Meldung **„Router-Adresse gewechselt zu …“** |

Bei einem **Update** gibt das Gateway die Adresse vorher ordentlich ab – der
Wechsel dauert dann nur etwa eine Sekunde.

Kommt das alte Gateway zurück, nimmt es die Adresse **nicht** wieder an sich.
Das ist Absicht: kein Hin und Her. Das Hauptgateway hält die Adresse erst
wieder, wenn das andere einmal ausfällt oder beide neu starten. (Mit
eingeschalteter [Lastverteilung](#lastverteilung-mit-zwei-gateways) ist das
anders: dort holt ein zurückkehrendes Gateway seine Adresse nach einer Minute
zurück.)

### Alle Gateways fallen aus

Dann haben die ausgewählten Geräte **kein Internet**, auch wenn der Heimrouter
läuft. Die Karte zeigt „Kein Gateway mit Router-Adresse erreichbar“. Abhilfe:
ein Gateway wieder starten – oder [zurück zum Heimrouter](#rückfall-haus-failover-ausschalten).

## Datenverbrauch

Das Haus-Failover hat einen **eigenen Topf „Geräte“**, getrennt vom Topf der
Gateways (Notleitung, Kapitel 8):

| Topf | Standard | Was passiert, wenn er voll ist |
|---|---|---|
| Gateways (Notleitung) | 500 MB im Monat | der Tunnel pausiert; **Heartbeat und Alarme laufen weiter** |
| Geräte (Haus-Failover) | 2 GB im Monat, 300 MB am Tag | **nur die ausgewählten Geräte** werden über LTE gesperrt |

- Gezählt wird nur, was die Geräte **über LTE** verbrauchen – im
  Normalbetrieb nichts.
- Bei **80 %** kommt eine Meldung, bei **100 %** eine zweite, und die Geräte
  werden gesperrt. Ein neuer Tag bzw. Monat oder eine höhere Grenze heben die
  Sperre auf.
- Die **Drosselung** (Standard 2 Mbit/s je Gerät und Richtung) verhindert, dass
  ein einzelnes Gerät das Volumen in Minuten aufbraucht.
- Die Karte zeigt den Verbrauch heute und im Monat, die Geräteliste den
  Verbrauch je Gerät heute.

**Richtwerte** (grob, ohne Gewähr): Türgong und Smart-Home-Zentrale wenige MB
am Tag; eine Kamera mit Bewegungsclips 10–50 MB am Tag; eine Kamera mit
dauerndem Cloud-Upload mehrere hundert MB bis GB am Tag – dafür ist das
Haus-Failover nicht gedacht.

## IPv6

Der Heimrouter verteilt IPv6 an **alle** Geräte (per „Router Advertisement“).
Ein Gerät mit IPv6 würde dann für viele Ziele direkt über den Heimrouter
gehen – am Gateway vorbei. Bei einem Ausfall wäre es damit doch offline.

Deshalb liefert der **DNS-Filter** den ausgewählten Geräten **nur IPv4**
(keine AAAA- und HTTPS-Antworten). Sie verbinden sich dann über IPv4 und die
Router-Adresse. In der Geräteliste steht „nur IPv4“.

Grenzen:

- Geräte mit **fest eingetragenen IPv6-Zielen** umgehen das.
- Geräte mit **eigenem DoH** (verschlüsseltes DNS direkt im Gerät) fragen den
  DNS-Filter nicht und umgehen es ebenfalls.
- GateControl verteilt bewusst **kein eigenes IPv6** – das träfe alle Geräte.

Wer IPv6 im Heimnetz nicht braucht, kann es im Heimrouter ausschalten. Dann
gibt es dieses Problem gar nicht.

## Rückfall: Haus-Failover ausschalten

Karte „Haus-Failover“ → **„Haus-Failover ausschalten“**. Das geht jederzeit
und läuft so ab:

1. **Ab sofort** nennt DHCP den ausgewählten Geräten wieder den Heimrouter
   als Router und als DNS das, was alle anderen Geräte bekommen.
2. Die Geräte übernehmen das bei ihrer **nächsten Lease-Verlängerung** –
   spätestens nach der halben Lease-Zeit. Schneller: Gerät neu verbinden oder
   neu starten.
3. **Bis dahin halten die Gateways die Router-Adresse weiter** – kein Gerät
   verliert das Internet. Die Karte zeigt „Rückfall läuft: 2 von 5 Geräten
   haben den Heimrouter übernommen“.
4. Haben alle Geräte gewechselt (oder ist die Lease-Zeit bekannter Geräte
   vorbei), schaltet GateControl das Haus-Failover ganz aus: Die Gateways
   entfernen Router-Adresse, Regeln und keepalived.

**„Jetzt ganz ausschalten“** (während der Rückfall läuft) entfernt die
Router-Adresse sofort. Geräte, die sie noch eingetragen haben, sind dann bis
zur nächsten Lease-Verlängerung ohne Internet.

Wird die **Adressvergabe** selbst an den Heimrouter zurückgegeben
([Kapitel 9](09-adressvergabe-dhcp.md)), bekommen die Geräte ohnehin den
Heimrouter – schalte das Haus-Failover vorher aus.

## Fehlersuche

| Symptom | Ursache | Lösung |
|---|---|---|
| „Einschalten“ bleibt grau | ein Punkt unter „Vor dem Einschalten“ fehlt | den roten Punkt beheben; die Zeile nennt den Grund |
| Gateway in der Auswahl ausgegraut: „Notleitung aus“ | ohne Notleitung kein Weg über LTE | Notleitung dieses Gateways einschalten (Kapitel 8) |
| ausgegraut: „Selbsttest: keine schwebende Router-Adresse“ | keepalived, `NET_RAW` oder die Plattform fehlen | Karte „Was dieses Gateway kann“ zeigt Grund und Abhilfe; Compose-Datei aktualisieren |
| „Die Adresse ist belegt“ | ein Gerät, eine Reservierung oder Lease nutzt sie schon | „Vorschlag übernehmen“ oder eine andere Adresse außerhalb des DHCP-Bereichs |
| Gerät hat noch den Heimrouter als Router | Lease noch nicht verlängert | warten (halbe Lease-Zeit) oder Gerät neu verbinden |
| Gerät hat die Router-Adresse, aber kein Internet | kein Gateway hält die Adresse (Karte: „niemand“) | Zustand der Gateways prüfen; keepalived-Fehler stehen in der Zeile des Gateways |
| **„Zwei Gateways halten die Router-Adresse“** | VRRP kommt zwischen den Gateways nicht an | Firewall auf den Gateway-Rechnern: Protokoll 112 zwischen den Gateways erlauben; bei Proxmox die IP-/MAC-Filter prüfen (Testprotokoll Schritt 12) |
| Wechsel bei Gateway-Ausfall dauert lange oder klappt nicht | Hypervisor blockt die zweite MAC/Adresse, Switch mit Portschutz | bei VMs „MAC-Spoofing“ bzw. „Promiscuous Mode“ erlauben; Portschutz am Switch prüfen |
| Bei Festnetz-Ausfall: Gerät offline, Karte zeigt „über LTE“ | Gerät nutzt IPv6 direkt oder eigenes DoH | „nur IPv4“ wirkt nur über den DNS-Filter – IPv6 im Heimrouter ausschalten oder DoH im Gerät aus |
| Bei Festnetz-Ausfall: Karte zeigt weiter „Festnetz“ | Notleitung des haltenden Gateways nicht aktiv | Kapitel 8, Fehlersuche der Notleitung; die Zeile des Gateways zeigt „Notleitung nicht eingerichtet“ |
| Meldung „Datenvolumen der Geräte verbraucht“ | Topf „Geräte“ voll | Grenze erhöhen oder warten; Geräte mit viel Volumen abwählen |
| Hinweis „ohne Drosselung“ | Kernel-Modul `xt_hashlimit` fehlt | läuft ohne Drosselung weiter; Grenzen bewusst wählen |
| Hinweis „ohne conntrack“ | Programm `conntrack` fehlt (nativer Installer alt) | `apt install conntrack` im Container/LXC; sonst brechen beim Umschalten lange UDP-Verbindungen erst nach Minuten ab |
| Gateway-Zeile „Fehler: forward_off“ | Weiterleiten auf dem Host aus und nicht einschaltbar | auf dem Host `net.ipv4.ip_forward=1` setzen (bei Docker ist es meist schon an) |

## FAQ

### Muss ich dafür DHCP an GateControl übergeben?

Ja. Nur so bekommen die ausgewählten Geräte eine andere Router-Adresse als die
übrigen. Viele Heimrouter erlauben das nicht je Gerät. Siehe
[Kapitel 9](09-adressvergabe-dhcp.md).

### Ändert sich etwas für Geräte, die ich nicht auswähle?

Nein. Sie bekommen weiter den Heimrouter und das DNS wie bisher.

### Gehen die ausgewählten Geräte im Normalbetrieb langsamer?

Kaum. Das Gateway reicht ihre Pakete an den Heimrouter weiter (ohne
Umrechnung, die Antworten kommen direkt vom Heimrouter). Für wenige Geräte mit
wenig Verkehr ist das nicht spürbar. Für Fernseher und große Downloads ist das
Haus-Failover nicht gedacht.

### Funktionieren meine Portfreigaben im Heimrouter weiter?

Ja, im Normalbetrieb unverändert. Im Notbetrieb über LTE gibt es keine
Portfreigaben von außen – das liegt am Mobilfunknetz (meist ohne eigene
öffentliche Adresse). Für den Zugriff von außen gibt es die Routen von
GateControl durch den Tunnel.

### Was ist, wenn das Gateway mit der Adresse gerade aktualisiert wird?

Es gibt die Adresse vorher ab, ein anderes Gateway übernimmt in etwa einer
Sekunde. Mit nur einem Gateway sind die Geräte für die Dauer des Updates
offline.

### Warum nimmt das Hauptgateway die Adresse nach einem Neustart nicht zurück?

Damit die Adresse nicht unnötig hin- und herspringt (jeder Wechsel bricht
laufende Verbindungen ab). Welches Gateway sie gerade hält, zeigt die Karte.

### Kann ich zwei Router-Adressen haben, damit sich die Gateways die Last teilen?

Ja, mit der [Lastverteilung mit zwei Gateways](#lastverteilung-mit-zwei-gateways)
(unten). Sie ist optional und standardmäßig aus.

### Ist die VRRP-Verbindung zwischen den Gateways geschützt?

Die Gateways sprechen nur mit den ihnen bekannten Partnern (Unicast) und
verwerfen Pakete von anderen. Ein Kennwort je Heimnetz schützt vor
Verwechslungen. Gegen jemanden, der im Heimnetz gezielt Pakete fälscht,
schützt VRRP nicht – der könnte genauso dem Heimrouter die Adresse streitig
machen.

### Hochstufen im Hausalarm?

Bleibt wie in [Kapitel 8](08-notleitung.md) beschrieben: Fällt das Festnetz mit
dem Heimrouter aus und meldet der WLAN-Wächter innerhalb von ± 2 Minuten etwas,
wird der Hausalarm „hoch“. Das Haus-Failover ändert daran nichts.

### Wo steht die Technik dahinter?

In [feature-house-failover.md](../feature-house-failover.md) (Vertrag
Gateway ↔ Server, Rollen, Meldungen). Die Prüfung von Hand steht im
[Testprotokoll](../testprotokoll-notleitung.md), Teil 5.

## Lastverteilung mit zwei Gateways

Hast du zwei (oder mehr) geeignete Gateways, kannst du die ausgewählten Geräte
auf **zwei schwebende Router-Adressen** verteilen: **Adresse A** und
**Adresse B**. Normal hält das Hauptgateway Adresse A und die erste Reserve
Adresse B. So leiten **beide** Gateways im Alltag Geräte weiter. Fällt eines
aus, hält das andere beide Adressen. Die Lastverteilung ist **optional und
standardmäßig aus** – ohne sie läuft das Haus-Failover wie oben beschrieben mit
einer Adresse.

```text
                 Adresse A (z. B. 192.0.2.10)    Adresse B (z. B. 192.0.2.11)
Hauptgateway     hält A (Priorität 150)          Reserve für B (100)
erste Reserve    Reserve für A (100)             hält B (Priorität 150)
weitere          Reserve für beide (50, 25)      Reserve für beide (50, 25)

Kamera, Alarmanlage   → Router = Adresse A
Türgong, Smart Home   → Router = Adresse B
```

### Was sie bringt – und was nicht

**Sie bringt:**

- **Beide Wege sind ständig in Gebrauch.** Jedes der zwei Gateways leitet
  jeden Tag Geräte weiter – im Notbetrieb auch beide über LTE. Ein Fehler (eine
  Firewall-Regel, ein vergessenes Update, ein Problem mit der zweiten Adresse)
  fällt so im Alltag auf und nicht erst beim Ausfall.
- **Die Arbeit ist verteilt.** Weiterleiten und Umrechnen (NAT) teilen sich zwei
  Gateways. Das entlastet schwächere Hardware, etwa einen Pi mit USB-2-Netz.
- **Ein Ausfall trifft zunächst nur die Hälfte.** Fällt ein Gateway aus, haben
  nur die Geräte an seiner Adresse einen Aussetzer von 3–4 Sekunden; die
  anderen merken nichts.

**Sie bringt nicht:**

- **Kein schnelleres Internet.** Jedes Gerät geht weiter über **ein** Gateway
  und **eine** Leitung – normal den Heimrouter, im Notbetrieb den
  Ersatzrouter. Es gibt keine Bündelung von Leitungen und keine doppelte
  Bandbreite.
- **Keine automatische Verteilung nach Auslastung.** Welches Gerät über welche
  Adresse geht, legst du fest (mit einem Vorschlag von GateControl). Nichts
  verschiebt sich von selbst – das wäre schwer nachvollziehbar und würde im
  Notbetrieb laufende Verbindungen abreißen.
- **Kein Ersatz für den Rückfall.** Fallen **alle** Gateways aus, haben die
  ausgewählten Geräte kein Internet – wie ohne Lastverteilung.

Bei wenigen Geräten mit wenig Verkehr (Türgong, Sensoren) ist die geteilte
Last selten entscheidend. Der eigentliche Nutzen ist, dass beide Wege erprobt
bleiben.

### Voraussetzungen

| Was | Warum |
|---|---|
| **Haus-Failover ist eingeschaltet** (siehe oben) | die Lastverteilung erweitert es |
| **zwei Gateways**, die den Selbsttest „Weiterleiten mit NAT“ und „Schwebende Router-Adresse“ bestanden haben **und online** sind | sonst bietet die Karte den Schalter gar nicht an |
| beide sind im Haus-Failover dabei: **Hauptgateway** und **erste Reserve** | sie halten normal Adresse A bzw. B |
| eine Gateway-Version mit Lastverteilung (Fähigkeit `house-lb`) auf beiden | ältere Gateways kennen Adresse B nicht |
| eine **zweite freie Adresse** im Heimnetz, außerhalb des DHCP-Bereichs | Adresse B |
| Notleitung auf beiden | wie beim Haus-Failover, damit beide im Notbetrieb über LTE leiten |

„Online“ heißt: Der Server hat in den letzten Minuten (Grenze „Gateway gilt
als ausgefallen“, Standard 90 s) einen Heartbeat bekommen. Ein Gateway, das
gerade aus einer Pool-Wartezeit zurückkommt, zählt also schon.

Es kommen **keine neuen Rechte** und keine neuen Ports dazu. Zwischen den
Gateways muss VRRP (IP-Protokoll 112) durchkommen – das ist schon für das
Haus-Failover nötig.

### Einrichtung

Karte **„Haus-Failover“** → Abschnitt **„Lastverteilung (zwei
Router-Adressen)“**. Der Abschnitt erscheint, solange das Haus-Failover an ist.

1. **Adresse B wählen.** Es gelten dieselben Regeln wie für Adresse A: im
   Heimnetz, außerhalb des DHCP-Bereichs, frei (kein Gerät, keine
   Reservierung, keine Lease, kein Gateway, nicht der Heimrouter) – und
   **nicht** Adresse A. „Vorschlag übernehmen“ setzt eine freie Adresse ein.
   Ein Beispiel: Adresse A `192.0.2.10`, Adresse B `192.0.2.11`.
   → **„Adresse B speichern“**.
2. **Liste prüfen.** Drei Haken müssen grün sein: Haus-Failover an, zwei
   Gateways bereit, Adresse B frei. Ein roter Punkt nennt den Grund.
3. **Schalter „Lastverteilung (zwei Router-Adressen)“** einschalten und
   bestätigen.
4. GateControl verteilt die Geräte **abwechselnd** (A, B, A, B, …), wenn du
   noch keine eigene Verteilung gespeichert hast. Die Tabelle „Verteilung der
   Geräte“ zeigt für jedes Gerät die Router-Adresse und über welches Gateway
   es normal geht.

Danach richten die Gateways Adresse B ein (innerhalb von etwa 10–30
Sekunden). Die Karte zeigt „Hält Adresse A“ und „Hält Adresse B“, das
Abzeichen oben rechts zeigt **„verteilt“**.

**Wann wirkt es?** Die Geräte an Adresse B bekommen sie bei ihrer **nächsten
Lease-Verlängerung** – spätestens nach der halben Lease-Zeit (bei bekannten
Geräten mit 3 Tagen also nach etwa 36 Stunden). Schneller: das Gerät kurz vom
WLAN trennen oder neu starten. Bis dahin gehen sie weiter über Adresse A –
das ist kein Fehler, sie haben die ganze Zeit Internet.

### Verteilung ändern

In der Tabelle **„Verteilung der Geräte“** wählst du je Gerät „Adresse A“ oder
„Adresse B“. Geänderte Zeilen sind mit „nicht gespeichert“ markiert, bis du
**„Verteilung speichern“** drückst. Deine Auswahl bleibt erhalten, auch wenn
sich die Karte zwischendurch aktualisiert.

- **„Vorschlag übernehmen (abwechselnd)“** verteilt alle Geräte neu: A, B, A,
  B, … in der Reihenfolge der Liste. Bei einer geraden Zahl von Geräten sind
  beide Adressen gleich voll.
- **Neue Geräte** (unter „Einstellungen ändern“ angehakt) kommen automatisch
  an die Adresse mit weniger Geräten. Bestehende Geräte bleiben, wo sie sind.
- Die Zeile unter der Tabelle zählt die Geräte je Adresse.
- Eine Änderung wirkt wie oben bei der **nächsten Lease-Verlängerung**. Bis
  dahin halten die Gateways beide Adressen – kein Gerät verliert das Internet.

**Tipps zur Verteilung:**

- Geräte mit mehr Verkehr (eine Kamera mit Bewegungsclips) auf beide Adressen
  aufteilen, nicht alle auf eine.
- Hat ein Gateway schwächere Hardware (Pi mit USB-2-Netz), gib ihm die Geräte
  mit wenig Verkehr. Welche Adresse welches Gateway normal hält, steht über
  der Tabelle: „Normal: Adresse A bei …, Adresse B bei …“.
- Wer ein Gateway später gezielt entlasten will, verschiebt einzelne Geräte
  von Hand. GateControl verschiebt nie von selbst.

### Verhalten bei Ausfall

**Ein Gateway fällt aus** (Strom, Update, Absturz):

| Zeit | Was passiert |
|---|---|
| t = 0 | z. B. die erste Reserve (hält Adresse B) ist weg |
| ≈ 3–4 s | Das Hauptgateway übernimmt Adresse B und hält jetzt **beide** Adressen |
| ≈ 5 s | Die Geräte an B gehen über das Hauptgateway – im Notbetrieb über LTE |
| kurz danach | Meldung **„Adresse B übernommen von …“** (Thema Netzwerk); die Karte zeigt „ein Gateway hält beide“ |

Die Geräte an Adresse A merken nichts. Bei einem **Update** gibt das Gateway
seine Adresse vorher ordentlich ab – dann dauert der Wechsel nur etwa eine
Sekunde.

**Das Gateway kommt zurück:**

| Zeit | Was passiert |
|---|---|
| t = 0 | Das Gateway läuft wieder und meldet sich |
| 60 s | Es holt **seine** Adresse zurück (die mit seiner höheren Priorität) |
| kurz danach | Meldung **„Adresse B wieder bei …“**; die Karte zeigt wieder „verteilt“ |

Die Wartezeit von einer Minute verhindert ein Hin und Her, wenn ein Gateway
wackelt (zum Beispiel mehrmals neu startet). Beim Zurückholen haben die
Geräte dieser Adresse einen kurzen Aussetzer; im Notbetrieb über LTE bauen
sich ihre laufenden Verbindungen einmal neu auf.

**Das Festnetz fällt aus:** Beide Gateways schalten ihre Notleitung um und
leiten ihre Geräte über den Ersatzrouter – jedes mit eigener Umrechnung
(NAT). Es kommt wie gewohnt **eine** Meldung „Haus-Failover aktiv über LTE“.
„Haus-Failover wieder normal“ kommt erst, wenn **beide** Gateways wieder über
den Heimrouter gehen.

**Beide Gateways fallen aus:** Kein Gateway hält eine Adresse – die
ausgewählten Geräte haben kein Internet, auch wenn der Heimrouter läuft. Ein
weiteres Gateway (Reserve mit Priorität 50/25) übernimmt beide Adressen, wenn
es eines gibt. Sonst hilft der [Rückfall](#rückfall-haus-failover-ausschalten).

**Datenvolumen:** Der Topf „Geräte“ (Grenze im Monat und am Tag) gilt
**gemeinsam für beide Adressen**. Jedes Gateway zählt, was es über LTE
weiterleitet; der Server zählt beide zusammen. Ist die Summe bei 80 %, kommt
eine Meldung, bei 100 % eine zweite – dann sperren **beide** Gateways die
ausgewählten Geräte über LTE (mit dem Zusatz „Der Topf gilt gemeinsam für beide
Router-Adressen“). Gateways und Alarme laufen weiter. Ein neuer Tag bzw.
Monat oder eine höhere Grenze heben die Sperre auf. Die Drosselung gilt wie
bisher je Gerät.

### Rückfall: Lastverteilung ausschalten

Schalter **„Lastverteilung (zwei Router-Adressen)“** ausschalten. Der Dialog
erklärt den Ablauf:

1. **Ab sofort** nennt DHCP **allen** ausgewählten Geräten wieder **Adresse
   A**.
2. Die Geräte an Adresse B übernehmen das bei ihrer **nächsten
   Lease-Verlängerung** – spätestens nach der halben Lease-Zeit. Schneller:
   Gerät neu verbinden.
3. **Bis dahin halten die Gateways Adresse B weiter.** Kein Gerät verliert das
   Internet. Die Karte zeigt „Rückfall der Lastverteilung läuft: 1 von 2
   Geräten an Adresse B haben Adresse A übernommen“.
4. Haben alle Geräte an B gewechselt (oder ist die Lease-Zeit bekannter Geräte
   vorbei), entfernen die Gateways Adresse B von selbst. Adresse A bleibt die
   ganze Zeit, wo sie ist – das Haus-Failover läuft ohne Unterbrechung weiter
   wie mit einer Adresse.

**„Adresse B jetzt entfernen“** (während der Rückfall läuft) entfernt sie
sofort. Geräte, die B noch eingetragen haben, sind dann bis zur nächsten
Lease-Verlängerung ohne Internet.

Schaltest du das **ganze Haus-Failover** aus, endet die Lastverteilung mit
ihm; beim nächsten Einschalten ist sie wieder aus.

### Fehlersuche

| Symptom | Ursache | Lösung |
|---|---|---|
| Abschnitt zeigt „Nicht verfügbar: Es braucht zwei Gateways …“ | weniger als zwei Gateways mit bestandenem Selbsttest, neuer Version und Heartbeat | Karte „Was dieses Gateway kann“ auf beiden prüfen; Gateway-Update; ein offline-Gateway starten |
| Schalter grau, Punkt „Hauptgateway und erste Reserve brauchen ein Gateway-Update“ | eines der beiden kennt Adresse B nicht | Update ([Kapitel 6](06-gateway-aktualisieren.md)) |
| Punkt „Hauptgateway und mindestens eine Reserve wählen“ | nur ein Gateway im Haus-Failover | unter „Einstellungen ändern“ eine Reserve anhaken |
| „Adresse B muss sich von Adresse A unterscheiden“ / „belegt“ / „im DHCP-Bereich“ | Adresse B passt nicht | „Vorschlag übernehmen“ oder eine andere freie Adresse außerhalb des Bereichs |
| Gerät hat nach dem Umstellen noch Adresse A als Router | Lease noch nicht verlängert | warten (halbe Lease-Zeit) oder Gerät neu verbinden |
| Abzeichen „ein Gateway hält beide“ bleibt | das andere Gateway ist weg oder nicht bereit | Zeile des Gateways in der Tabelle: „offline“, „gestört“? Gateway starten; nach dem Start dauert es eine Minute |
| Abzeichen „niemand hält Adresse B“ | kein erreichbares Gateway hat B, z. B. beide Partner weg oder keepalived-Fehler | Zustand der Gateways prüfen; die Geräte an B haben so lange kein Internet |
| **„Zwei Gateways halten Adresse B“** | VRRP kommt zwischen den Gateways nicht an | wie beim Haus-Failover: Protokoll 112 zwischen den Gateways erlauben, Proxmox-/Hypervisor-Filter prüfen |
| Adresse wechselt immer wieder hin und her | ein Gateway startet ständig neu oder verliert kurz das Netz | Ursache am Gateway beheben (Strom, Kabel, Speicher); notfalls Lastverteilung aus, dann gibt es nur noch Adresse A ohne Zurückholen |
| Nach einem Wechsel im Notbetrieb: Geräte an einer Adresse kurz offline | laufende Verbindungen werden beim Wechsel bewusst neu aufgebaut | normal; nach wenigen Sekunden wieder da |
| Meldung „Datenvolumen der Geräte verbraucht“, obwohl jedes Gateway wenig zeigt | der Topf gilt für die Summe beider | Grenze erhöhen oder Geräte mit viel Verkehr abwählen |
| Gateway-Zeile nennt bei B einen Fehler (`bad_vip_b` u. ä.) | das Gateway hat Adresse B verworfen, A läuft weiter | Adresse B neu speichern; Server und Gateway auf aktuellem Stand? |

### FAQ zur Lastverteilung

#### Wird mein Internet schneller?

Nein. Jedes Gerät geht über ein Gateway und eine Leitung. Die Lastverteilung
verteilt nur die Arbeit des Weiterleitens auf zwei Gateways und hält beide
Wege in Übung.

#### Warum verteilt GateControl nicht automatisch nach Auslastung?

Eine Änderung der Router-Adresse wirkt erst bei der nächsten
Lease-Verlängerung – also nach Stunden. Bis dahin hätte sich die Last längst
wieder geändert. Außerdem reißt jeder Wechsel im Notbetrieb die laufenden
Verbindungen ab. Bei wenigen ausgewählten Geräten bringt es kaum etwas. Eine
feste, nachvollziehbare Verteilung ist hier besser.

#### Brauche ich dafür ein drittes Gateway?

Nein. Zwei reichen. Ein drittes ist Reserve für **beide** Adressen und
übernimmt, wenn beide anderen ausfallen.

#### Warum holt ein Gateway „seine“ Adresse zurück – beim Haus-Failover mit einer Adresse aber nicht?

Mit einer Adresse gibt es nichts zu verteilen; jeder Wechsel wäre nur ein
unnötiger Aussetzer. Mit zwei Adressen soll sich die Verteilung nach einem
Ausfall wieder einstellen, sonst hielte auf Dauer ein Gateway beide. Die
Minute Wartezeit fängt ein wackelndes Gateway ab.

#### Was passiert mit dem Datenvolumen, wenn beide Gateways über LTE leiten?

Beide zählen, der Server addiert. Die Grenzen gelten für die Summe – so kann
die Lastverteilung den Topf nicht verdoppeln.

#### Funktioniert das mit DHCP-Ausfallschutz (zwei DHCP-Gateways)?

Ja. Alle DHCP-Gateways bekommen dieselben Reservierungen mit Adresse A oder B
je Gerät. Welches Gateway gerade DHCP macht und welches welche Router-Adresse
hält, ist unabhängig voneinander.

#### Kann ich Adresse B später ändern?

Ja, auch während die Lastverteilung läuft („Adresse B speichern“). Die
Gateways übernehmen die neue Adresse, Adresse A bleibt dabei, wo sie ist. Die
Geräte an B bekommen die neue Adresse bei ihrer nächsten Lease-Verlängerung –
bis dahin haben sie über die alte keinen Router. Besser: erst Lastverteilung
aus, warten bis der Rückfall fertig ist, dann neue Adresse B und wieder ein.

#### Wo steht die Technik dahinter?

In [feature-house-failover.md](../feature-house-failover.md), Abschnitt 10
(Vertrag Gateway ↔ Server). Die Prüfung von Hand steht im
[Testprotokoll](../testprotokoll-notleitung.md), Teil 6.

Weiter mit [Kapitel 11: Fernwartung per SSH](11-fernwartung-ssh.md) – ein Terminal auf dem Gateway, direkt im Portal.
