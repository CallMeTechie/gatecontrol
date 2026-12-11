# 10. Haus-Failover

[← Adressvergabe (DHCP)](09-adressvergabe-dhcp.md) · [Inhaltsverzeichnis](README.md)

Mit dem **Haus-Failover** bleiben ausgewählte Geräte – etwa Kameras, Türgong
oder die Smart-Home-Zentrale – auch dann online, wenn das Festnetz ausfällt.
Dieses Kapitel erklärt, wie es funktioniert, was du dafür brauchst, wie du es
einrichtest, was bei einem Ausfall passiert und wie du es wieder ausschaltest.

> **Stand dieser Version:** eine schwebende Router-Adresse je Heimnetz. Zwei
> Adressen mit Lastverteilung kommen in einem späteren Schritt. Das
> Haus-Failover ist optional und standardmäßig aus.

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
wieder, wenn das andere einmal ausfällt oder beide neu starten.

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

Noch nicht – das ist der nächste Schritt (Lastverteilung).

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
