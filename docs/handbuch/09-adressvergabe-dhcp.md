# 9. Adressvergabe (DHCP) durch GateControl

[← Notleitung](08-notleitung.md) · [Inhaltsverzeichnis](README.md)

Ein Gateway kann die **Adressvergabe** im Heimnetz vom Heimrouter übernehmen.
Dieses Kapitel erklärt, was das ist, wann es sich lohnt, wie du umstellst, was
bei einem Ausfall passiert und wie du jederzeit zurückkommst.

> **Stand dieser Version:** Die Adressvergabe läuft auf einem Gateway je
> Heimnetz. Mit nur diesem einen gibt es keinen Ersatz: fällt es länger aus als
> die Lease-Zeit, verlieren Geräte ihre Adresse. Mit einem **zweiten Gateway**
> kannst du optional den
> [Ausfallschutz](#mit-zwei-oder-mehr-gateways-ausfallschutz) einschalten – dann
> übernimmt das andere. Lies vorher
> [„Was passiert bei einem Ausfall?“](#was-passiert-bei-einem-ausfall).

## Was ist DHCP? (in einfachen Worten)

Jedes Gerät im Heimnetz braucht eine **Adresse** (z. B. `192.0.2.57`), damit
andere Geräte es finden. Außerdem muss es wissen, **wo es ins Internet geht**
(der „Router“) und **wen es nach Namen fragt** (der „DNS-Server“).

Das alles bekommt ein Gerät beim Verbinden automatisch – von einem
**DHCP-Server**. Bisher ist das fast immer der Heimrouter. Die Adresse wird nur
„geliehen“: für eine bestimmte Zeit, die **Lease-Zeit**. Vor Ablauf fragt das
Gerät nach einer Verlängerung (nach der halben Zeit). Antwortet niemand, behält
es die Adresse bis zum Ende der Lease – danach hat es keine mehr.

Wichtig: In einem Heimnetz darf es nur **einen** DHCP-Server geben. Zwei
verteilen sich gegenseitig die Adressen durcheinander.

## Wann lohnt es sich, wann nicht?

**Es lohnt sich, wenn …**

- dein Heimrouter **keinen eigenen DNS-Server** zulässt (viele Speedport-Modelle,
  Kabel-Router) und du den **DNS-Filter** für alle Geräte nutzen willst – ohne
  ihn an jedem Gerät einzutragen. Mit GateControl als DHCP-Server bekommen alle
  Geräte den Filter automatisch.
- du **feste Adressen** (Reservierungen) bequem aus dem Netzwerk-Wächter heraus
  verwalten willst, mit den Namen, die du dort vergeben hast.
- du später das **Haus-Failover** (ausgewählte Geräte über die Notleitung) nutzen
  willst – das baut auf der Adressvergabe durch GateControl auf.

**Es lohnt sich nicht (oder noch nicht), wenn …**

- du nur **ein Gateway** hast und es nicht ausfallsicher betreiben kannst
  (keine USV, häufige Bastelei, ein Pi auf einer wackligen SD-Karte). Dann hängt
  das ganze Heimnetz an diesem einen Gerät.
- dein Heimrouter DNS und feste Adressen schon so kann, wie du es brauchst.
- das Gateway seine Adresse **nicht fest** bekommen kann.

## Voraussetzungen

1. **Ein Gateway mit der Fähigkeit „DHCP“** (aktuelle Gateway-Version). Im
   Reiter **„Notleitung & DHCP“** zeigt „Was dieses Gateway kann“: „DHCP-Server“
   muss **geht** sein.
2. **Eine feste Adresse für das Gateway** – siehe nächster Abschnitt. Das ist
   die wichtigste Voraussetzung.
3. **Der Dienst „dhcp“** neben dem Gateway (eigener Container mit ISC Kea):
   - **Raspberry Pi (Pi-Image):** nichts zu tun, er wird beim Vorbereiten
     selbst angelegt.
   - **Synology / Linux mit Docker:** die aktuelle `docker-compose.yml` des
     Gateways verwenden (sie enthält den Dienst `dhcp` und beim Gateway das
     Volume `dhcp-data`, [Kapitel 6](06-gateway-aktualisieren.md)) und einmal
     `docker compose --profile dhcp up -d` ausführen.
   - **Proxmox-LXC (nativer Installer):** in dieser Version noch nicht. In einer
     **VM mit Docker** geht es.
4. **Zugang zur Oberfläche deines Heimrouters** – du schaltest dort den DHCP-Server
   aus (und im Notfall wieder ein).
5. Empfohlen: das Gateway an einer **USV**, damit ein kurzer Stromausfall es
   nicht abschaltet.

**Rechte:** Der Dienst `dhcp` braucht nur `NET_RAW` (Kea antwortet Geräten ohne
Adresse) und `NET_BIND_SERVICE` (Ports 67 und 68). Der Gateway-Container bekommt
keine neuen Rechte.

### Feste Adresse für das Gateway

**Warum?** Ein Gateway, das selbst Adressen verteilt, darf seine **eigene**
Adresse nicht per DHCP holen. Nach einem Neustart würde es den Heimrouter
fragen – dessen DHCP ist dann aber aus – oder sich selbst, der noch gar nicht
läuft. Es stünde ohne Adresse da, und das Heimnetz ohne DHCP.

**Woran erkennt GateControl das?** Der Selbsttest prüft (nur lesend): ob die
Adresse vom Betriebssystem als „per DHCP bezogen“ markiert ist und ob ein
DHCP-Client auf dem Rechner läuft (er hält dann den Port 68). Das Ergebnis steht
unter „Was dieses Gateway kann“ › **„Feste Adresse im Heimnetz“** und im
Assistenten in Schritt 1. Ohne feste Adresse lässt sich die Rolle **nicht**
einschalten.

**Tipp:** Nimm die Adresse, die das Gateway heute hat, und achte darauf, dass
sie **außerhalb des künftigen DHCP-Bereichs** liegt (Beispiel: Bereich `…100`
bis `…199`, Gateway `…20`). Trage sie auch im Heimrouter nicht in dessen
Bereich ein.

#### Synology DSM

1. DSM öffnen: **Systemsteuerung › Netzwerk › Netzwerkschnittstelle**.
2. Die Schnittstelle im Heimnetz wählen (z. B. „LAN 1“; mit Open vSwitch
   „ovs_eth0“) › **Bearbeiten**.
3. Reiter **IPv4**: **„Manuelle Konfiguration verwenden“**.
4. IP-Adresse, Subnetzmaske, Gateway (= Heimrouter) und DNS-Server eintragen.
5. **OK.** Die Verbindung zu DSM bricht kurz ab. Hat das NAS mehrere
   Schnittstellen mit „Automatisch“, alle umstellen – sonst läuft weiter ein
   DHCP-Client.
6. Im Portal **„Erneut prüfen“**.

#### Raspberry Pi (Pi-Image, NetworkManager)

```sh
nmcli -t -f NAME,DEVICE connection show
sudo nmcli connection modify "<Name>" ipv4.method manual \
  ipv4.addresses <Adresse>/<Präfix> ipv4.gateway <Heimrouter> ipv4.dns <DNS>
sudo nmcli connection up "<Name>"
```

Die SSH-Verbindung bricht ab; neu verbinden. Ist auch das **WLAN** des Pi per
DHCP verbunden, es ebenso fest einstellen oder ausschalten
(`nmcli radio wifi off`) – sonst hält sein DHCP-Client Port 68.

#### Linux mit Docker

Erst herausfinden, wer das Netz verwaltet:

| Verwaltung | So wird die Adresse fest |
|---|---|
| NetworkManager | wie beim Pi: `ipv4.method manual …` |
| systemd-networkd | in der `.network`-Datei `DHCP=yes` entfernen, `Address=`, `Gateway=`, `DNS=` eintragen, `sudo networkctl reload` |
| Netplan (Ubuntu) | `dhcp4: false`, dazu `addresses`, `routes` (via Heimrouter), `nameservers`, `sudo netplan apply` |
| ifupdown (`/etc/network/interfaces`) | `iface <if> inet dhcp` → `inet static` mit `address`, `netmask`, `gateway`, `sudo systemctl restart networking` |

#### Proxmox

- **VM mit Docker:** im Gast-System wie unter „Linux mit Docker“.
- **LXC:** Proxmox-Oberfläche › Container › **Netzwerk** › `net0` ›
  **Bearbeiten** › IPv4 **„Statisch“**, Adresse mit Präfix und Gateway
  eintragen, Container neu starten. (Die DHCP-Rolle selbst geht nativ im LXC
  in dieser Version noch nicht.)

**Prüfen:** In „Was dieses Gateway kann“ steht bei „Feste Adresse im Heimnetz“
**geht**.

### Und der Ersatzrouter?

Der Ersatzrouter der [Notleitung](08-notleitung.md) hat schon eine **feste
LAN-Adresse** und sein **DHCP ist aus** (Kapitel 8.2). Das bleibt so. Vergibt
GateControl die Adressen, ist das doppelt wichtig: Ein Ersatzrouter, der nach
einem Reset wieder DHCP macht, wäre ein **fremder DHCP-Server** – GateControl
meldet das sofort.

## Schritt-für-Schritt-Umstellung

Im Gateway: Reiter **„Notleitung & DHCP“** › Karte **„DHCP“** › **„Einrichten …“**.
Der Assistent führt durch sieben Schritte. Du kannst jederzeit aufhören; bis
Schritt 5 ändert sich im Heimnetz nichts.

### 9.1 Feste Adresse prüfen

Der Assistent zeigt, was noch fehlt: Gateway-Version, Selbsttest „DHCP-Server“,
**feste Adresse**, Dienst „dhcp“, Heimnetz bekannt, kein anderes Gateway mit der
Rolle. Fehlt die feste Adresse, steht die Anleitung für deine Plattform gleich
darunter. Danach **„Erneut prüfen“**.

### 9.2 Bereich wählen

Aus diesem Bereich bekommen **neue** Geräte eine Adresse. Am einfachsten nimmst
du denselben Bereich wie bisher im Heimrouter („Vorschlag übernehmen“ setzt
bei einem üblichen Heimnetz `…100` bis `…199`). Dazu:

- **Ausnahmen:** einzelne Adressen oder „von-bis“, die nie vergeben werden
  (z. B. Geräte, deren Adresse am Gerät selbst fest eingestellt ist).
- **Lease-Zeiten:** bekannte Geräte (mit Reservierung) **3 Tage**, neue Geräte
  **12 Stunden**. Lange Leases überbrücken einen Ausfall des Gateways.
- **DNS:** „Automatisch“ = der **DNS-Filter** dieses Gateways, wenn er an ist,
  sonst der Heimrouter. Nie beide gleichzeitig – sonst ginge der Filter am
  Heimrouter vorbei. Alternativ „Heimrouter“ oder eigene DNS-Server.

Die eigene Adresse des Gateways, der Heimrouter und die DNS-Server liegen nie
im Bereich – GateControl nimmt sie heraus und warnt, wenn die feste Adresse
des Gateways darin liegt.

### 9.3 Reservierungen abgleichen

**„Aus dem Netzwerk-Wächter übernehmen“** schlägt für jedes bekannte Gerät
seine **jetzige Adresse** vor – mit dem Namen aus dem Netzwerk-Wächter, auch
**Gäste**. Damit behalten Fernseher, Drucker, NAS und Kameras ihre Adresse, und
**Portfreigaben im Heimrouter bleiben gültig**.

- Geräte mit **wechselnder MAC** (Handys mit „privater WLAN-Adresse“) sind nicht
  angehakt: ihre MAC ändert sich, eine Reservierung hilft nicht.
- Sieh dir im Heimrouter die **festen Zuordnungen** und **Portfreigaben** an:
  Was dort fest war, braucht hier eine Reservierung. Fehlt ein Gerät, trägst
  du es von Hand ein (MAC, Adresse, Name).
- **„Geprüft – speichern“** schließt den Schritt ab.

### 9.4 Gateway-DHCP vorbereiten

**„Gateway-DHCP vorbereiten“** schickt die Einstellungen an das Gateway. Es
prüft sie mit Kea, startet Kea aber **noch nicht**. Gleichzeitig sucht es nach
anderen DHCP-Servern: Der Heimrouter sollte jetzt als **„fremder DHCP-Server“**
zu sehen sein. Das ist die Gegenprobe: Der Schutz funktioniert.

Steht dort „Kein anderer DHCP-Server zu sehen“, obwohl der Heimrouter noch DHCP
macht, stimmt etwas nicht (anderes Netz, Firewall) – dann nicht weitermachen.

### 9.5 DHCP im Heimrouter ausschalten

Jetzt schaltest du den DHCP-Server des Heimrouters aus. Vorher notieren oder
abfotografieren: Bereich, Lease-Zeit, feste Zuordnungen (für den Rückfall).
**IPv6 bleibt unverändert.**

**Allgemein:** Oberfläche des Heimrouters öffnen › „Heimnetz“, „LAN“ oder
„Netzwerk“ › „DHCP-Server“ › ausschalten › speichern.

**Beispiel Speedport:** Heimnetz › Heimnetz (LAN) – je nach Modell „Name und
Adresse des Routers“ bzw. „DHCP“ › „DHCP-Server“ ausschalten (bei manchen
Modellen unter den Experten-Einstellungen) › speichern.

**Beispiel FRITZ!Box:** Heimnetz › Netzwerk › Netzwerkeinstellungen ›
IPv4-Einstellungen (ggf. „weitere Einstellungen“) › Haken bei „DHCP-Server
aktivieren“ entfernen › Übernehmen.

Die Menünamen unterscheiden sich je nach Modell und Firmware. Danach im
Assistenten **„Ich habe DHCP im Heimrouter ausgeschaltet“** anhaken und
**„Erledigt – Gateway übernimmt“**.

### 9.6 Gateway übernimmt

Das Gateway prüft alle 20 Sekunden, ob noch ein anderer DHCP-Server antwortet.
Erst wenn **keiner mehr** antwortet, startet Kea. Solange steht dort „Wartet:
der Heimrouter vergibt noch Adressen“. Bleibt es dabei, ist der DHCP im
Heimrouter noch an (oder ein anderes Gerät verteilt Adressen).

### 9.7 Kontrolle

Geräte holen sich eine Adresse vom Gateway, wenn sie sich neu verbinden oder
ihre Lease verlängern (spätestens nach der halben Lease-Zeit). Schneller: ein
Handy kurz aus dem WLAN und wieder hinein. In der Karte erscheinen die
**aktiven Leases**; „seit dem Start“ zeigt, welche Geräte schon vom Gateway
versorgt sind.

**Prüfen:** Die Karte zeigt **„DHCP läuft“**, und mindestens ein Gerät hat eine
Adresse „seit dem Start“.

## Im Betrieb

- **Zustand:** Kea läuft, fremder DHCP-Server ja/nein, aktive Leases, Bereich,
  Router, DNS, Lease-Zeiten, Reservierungen.
- **Einstellungen und Reservierungen** lassen sich jederzeit ändern. Kea lädt
  sie neu, ohne Leases zu verlieren. Änderungen erreichen ein Gerät erst bei
  seiner nächsten Verlängerung – oder sofort, wenn du es neu verbindest.
- **Wächter:** Alle 30 Minuten prüft das Gateway, ob ein anderer DHCP-Server
  antwortet. Antwortet einer, kommt die Meldung **„Fremder DHCP-Server im
  Heimnetz“** (kritisch). Kea läuft weiter.
- **Updates** des Gateways unterbrechen die Adressvergabe nicht: Kea läuft im
  eigenen Dienst `dhcp`. Dieser wird beim automatischen Update nicht neu
  erstellt; neu erstellen kannst du ihn mit `docker compose up -d dhcp`
  (kurze Pause, Leases bleiben).
- **Benachrichtigungen** (Einstellungen › Benachrichtigungen, Thema „Netzwerk“):
  „Fremder DHCP-Server“, „DHCP im Heimnetz ohne Server“ und „DHCP wieder
  normal“ (kritisch), „DHCP-Gateway ohne feste Adresse“, „DHCP-Einstellungen
  abgelehnt“ (hoch), „DHCP läuft / gestoppt“ (Info). Mit Ausfallschutz
  zusätzlich: „Adressvergabe übernommen von …“, „Abgleich gestört“, „Backup
  vergibt die Adressen“ (hoch), „Partner wieder da“ und „Abgleich wieder in
  Ordnung“ (Entwarnung).

## Was passiert bei einem Ausfall?

| Was fällt aus | Was passiert |
|---|---|
| **Internet** (Festnetz) | Nichts an der Adressvergabe – sie läuft im Heimnetz weiter. |
| **GateControl-Server** | Nichts – das Gateway vergibt weiter Adressen. |
| **Gateway-Container** (Update, Neustart) | Nichts – Kea läuft im Dienst `dhcp` weiter. |
| **Stromausfall, alles startet neu** | Der Dienst `dhcp` startet Kea mit den gespeicherten Einstellungen wieder – auch ohne Server. Vorher prüft er, dass kein anderer DHCP-Server antwortet. |
| **Das ganze Gateway** (Gerät aus, kaputt) | Geräte behalten ihre Adresse bis zum Ende ihrer Lease (bekannte bis 3 Tage, neue bis 12 h). **Neue** Geräte bekommen keine Adresse. Nach Ablauf der Lease verlieren Geräte ihre Adresse. GateControl meldet nach 5 Minuten „DHCP im Heimnetz ohne Server“. |
| **Kea stürzt ab** | Das Gateway startet Kea nach 5 s, 30 s, 2 Min., 10 Min. neu – jedes Mal erst nach der Prüfung auf fremde DHCP-Server. Meldung „DHCP im Heimnetz ohne Server“, danach „wieder normal“. |

Mit zwei Gateways sieht das anders aus – siehe
[Ausfallschutz](#was-passiert-bei-ausfall-eines-zweier-oder-aller-gateways).

**Was tun, wenn das Gateway länger ausfällt?** Im Heimrouter den DHCP-Server
wieder einschalten ([Rückfall](#rückfall-adressvergabe-zurück-an-den-heimrouter)).
Kommt das Gateway später zurück, startet es Kea **nicht**, solange der
Heimrouter antwortet, und meldet „Fremder DHCP-Server“. Dann in GateControl
„Zurück an den Heimrouter“ – oder den Heimrouter wieder ausschalten.

## Rückfall: Adressvergabe zurück an den Heimrouter

In der Karte **„DHCP“**: **„Adressvergabe zurück an den Heimrouter“**.

1. Bestätigen: Kea auf dem Gateway stoppt sofort sauber; die Leases bleiben
   gespeichert.
2. **Gleich danach** im Heimrouter den DHCP-Server wieder einschalten – am
   besten mit demselben Bereich wie vorher (Speedport: Heimnetz › Heimnetz (LAN)
   › „DHCP-Server“ ein; FRITZ!Box: Heimnetz › Netzwerk › Netzwerkeinstellungen ›
   IPv4-Einstellungen › „DHCP-Server aktivieren“).
3. Geräte behalten ihre Adresse; bei der nächsten Verlängerung fragen sie
   den Heimrouter. Schneller: wichtige Geräte neu verbinden oder neu starten.

**Ohne Portal** (Gateway aus, kein Internet): nur Schritt 2. Mehr braucht es
nicht.

## Mit zwei oder mehr Gateways (Ausfallschutz)

Mit einem zweiten Gateway im selben Heimnetz entschärfst du die Schwachstelle
„ein Gateway“: Beide teilen sich die Adressvergabe. Fällt eines aus, vergibt
das andere weiter – mit allen Leases. Optional hält ein drittes Gateway eine
Kopie als Reserve. Standardmäßig ist das aus; mit nur einem Gateway bleibt
alles wie oben beschrieben.

### Wie hot-standby funktioniert (in einfachen Worten)

Stell dir zwei Kassen in einem Laden vor, aber nur eine ist geöffnet:

- **primary** – das Gateway, das schon vergibt. Es beantwortet alle Anfragen
  der Geräte.
- **standby** – das zweite Gateway. Es antwortet den Geräten nicht, bekommt
  aber **jede** vergebene Adresse sofort vom primary gemeldet (der
  „Lease-Abgleich“). Es weiß also jederzeit genau, welches Gerät welche
  Adresse hat.
- Beide fragen sich alle 10 Sekunden: „Lebst du noch?“ Schweigt der primary
  **30 Sekunden** lang, übernimmt der standby von selbst (Zustand
  `partner-down`) und beantwortet ab dann alle Anfragen.
- Kommt der primary zurück, holt er sich zuerst alle Leases vom standby
  (`syncing`), meldet sich bereit (`ready`) und übernimmt wieder. Der standby
  wartet wieder (`hot-standby`).
- **backup** (optional, drittes Gateway) – bekommt ebenfalls jede Lease, springt
  aber **nie von selbst** ein. Nur wenn primary **und** standby ausfallen,
  kannst du ihn im Portal einspringen lassen.

Die Software ist dieselbe wie bisher: ISC Kea, mit seinem eingebauten
Ausfallschutz („HA-Hook“, Modus hot-standby).

### Was passiert bei Ausfall eines, zweier oder aller Gateways?

| Was fällt aus | Ablauf | Für die Geräte |
|---|---|---|
| **standby** | Der primary merkt es nach höchstens 30 s und vergibt allein weiter (`partner-down`). Kommt der standby zurück, holt er sich die Leases und ist wieder bereit. Im Portal: „Nur noch ein Gateway vergibt“. | nichts |
| **primary** | 0 s: primary weg · ≈ 10 s: der nächste Herzschlag bleibt aus · ≈ 30 s: der standby übernimmt (`partner-down`), Meldung **„Adressvergabe übernommen von …“** · ab dann antwortet der standby. Kommt der primary zurück: Abgleich (`syncing`, bis 60 s Pause der Adressvergabe), dann wieder hot-standby, Meldung **„Partner wieder da“**. | Wer in den 30 s eine neue Adresse braucht, wartet kurz (Geräte fragen von selbst noch einmal). Bestehende Adressen bleiben. |
| **primary und standby** | Nach 5 Minuten: **„DHCP im Heimnetz ohne Server“**. Mit backup: nach 2 Minuten kannst du ihn im Portal einspringen lassen. Ohne backup: wie bei einem Gateway – Geräte behalten ihre Adresse bis zum Ende der Lease, danach Rückfall auf den Heimrouter. | bekannte Geräte bis 3 Tage, neue bis 12 h |
| **alle** (auch backup) | Wie bei einem Gateway: Geräte behalten ihre Adresse bis zum Ende der Lease; neue Geräte bekommen keine. [Rückfall](#rückfall-adressvergabe-zurück-an-den-heimrouter) von Hand. | wie oben |
| **nur die Verbindung zwischen den Gateways** (Firewall) | Beide laufen, erreichen sich aber nicht: der standby hält den primary für weg und vergibt mit. Nach 2 Minuten meldet GateControl **„Abgleich gestört“**; außerdem merkt der standby beim Prüfen, dass der primary noch antwortet. | Zwei Server vergeben – schnell beheben (Port 8647/TCP freigeben). |
| **Internet / GateControl-Server** | nichts – der Abgleich läuft direkt im Heimnetz. | nichts |

### Voraussetzungen

Für **jedes** Gateway im Ausfallschutz:

- dieselben Voraussetzungen wie oben: **feste Adresse**, Dienst `dhcp`,
  gleiches Heimnetz und **derselbe Heimrouter**;
- Gateway-Version mit Ausfallschutz und im Selbsttest („Was dieses Gateway
  kann“) die Zeile **„DHCP-Ausfallschutz“** bestanden: HA-Hook vorhanden,
  Partner erreichbar (sobald einer zugewiesen ist), Uhrzeit synchron;
- die Adresse des Gateways liegt **nicht** im DHCP-Bereich und ist für kein
  Gerät reserviert;
- **Uhrzeit per NTP** (siehe unten) und **Port 8647/TCP** zwischen den Gateways
  offen.

Nur Gateways, die das alles erfüllen, kannst du auswählen. Die anderen stehen in
der Auswahl mit dem Grund (z. B. „Update nötig“, „keine feste Adresse“).

### Einrichtung Schritt für Schritt

1. **Erst ein Gateway einrichten** – die Umstellung oben (9.1 bis 9.7). Der
   Ausfallschutz kommt danach.
2. Auf **allen** Gateways das Update einspielen und **einmal** den Dienst
   `dhcp` neu erstellen: `docker compose up -d dhcp` (der Dienst folgt dem
   automatischen Update nicht; kurze Pause, Leases bleiben). Das Pi-Image macht
   das beim nächsten Start selbst.
3. NTP auf allen Gateways prüfen, Port 8647/TCP zwischen ihnen freigeben.
4. Im Portal beim Gateway, das schon vergibt: **„Notleitung & DHCP“ › Karte
   „DHCP“ › „Ausfallschutz einrichten …“**.
5. **Standby** wählen, optional einen **backup**. Speichern.
6. Die Gateways richten sich ein (ein bis zwei Minuten): jedes erzeugt sein
   Zertifikat, der primary startet mit dem Ausfallschutz neu (kurze Pause), dann
   holt sich der standby alle Leases.
7. Fertig, wenn die Karte **„Ausfallschutz aktiv“** zeigt: primary
   „antwortet“, standby „bereit, bekommt jede Lease“, Lease-Abgleich „läuft“.

### Umstieg aus der Version mit einem Gateway

- Dein bisheriges Gateway wird automatisch **primary**. Es vergibt während der
  ganzen Einrichtung weiter; seine Leases bleiben erhalten.
- Bis alle Zertifikate da sind, vergibt es allein wie bisher. Der standby
  startet erst, wenn der primary mit dem Ausfallschutz läuft – so vergibt nie
  ein frisch dazugekommenes Gateway allein.
- Einstellungen, Reservierungen und Rückfall bleiben beim primary; der standby
  zeigt nur „Standby für …“.

### Uhrzeit, Firewall und Ports zwischen den Gateways

| Was | Wert | Wozu |
|---|---|---|
| Port | **8647/TCP**, beide Richtungen, nur im Heimnetz | Lease-Abgleich und Herzschlag |
| Port | 67/UDP (wie bisher) | DHCP für die Geräte |
| Uhrzeit | Abweichung unter 10 s (Selbsttest), Kea warnt ab 30 s und beendet den Ausfallschutz ab 60 s | Kea prüft bei jedem Herzschlag die Uhren |

- **Synology:** Systemsteuerung › Sicherheit › Firewall › Regel bearbeiten:
  Port 8647 (TCP) aus dem Heimnetz erlauben – auf beiden NAS. NTP:
  Systemsteuerung › Regionale Optionen › Zeit › „Mit einem NTP-Server
  synchronisieren“.
- **Raspberry Pi:** keine Echtzeituhr – `systemd-timesyncd` muss laufen
  (`timedatectl` zeigt „System clock synchronized: yes“). Mit Notleitung muss NTP
  auch über die Ersatzleitung gehen.
- **Linux/Proxmox:** Firewall (ufw, nftables, Proxmox-Firewall) für Port
  8647/TCP zwischen den Gateways öffnen.

**Sicherheit:** Der Abgleich ist verschlüsselt (TLS) und beide Seiten zeigen
ein Zertifikat vor. Jedes Gateway erzeugt sein Schlüsselpaar selbst, der
private Schlüssel verlässt das Gateway nie. GateControl verteilt nur die
öffentlichen Zertifikate der Partner – nur diese werden angenommen, und auch
ein Partner darf nur die Befehle des Abgleichs schicken. Der Abgleich läuft nur
auf der Heimnetz-Adresse, nie über das Internet oder den Tunnel.

### Die backup-Rolle

- Ein drittes Gateway (z. B. ein Raspberry Pi) bekommt jede Lease mit, vergibt
  aber **nie von selbst** – auch nicht, wenn primary und standby ausfallen.
- Fallen **beide** aus, zeigt die Karte nach 2 Minuten **„Backup jetzt
  einspringen lassen“**. Nach dem Bestätigen tauschen die Rollen: der backup wird
  primary, der alte primary standby, der alte standby backup. Kommen die beiden
  zurück, gleichen sie zuerst ab und vergeben nie allein.
- Solange primary oder standby erreichbar sind, ist der Knopf gesperrt.
- Ein automatisches Einspringen des backup kommt in einer späteren Version.

### Fehlersuche (Ausfallschutz)

| Symptom | Ursache | Lösung |
|---|---|---|
| Ein Gateway ist nicht auswählbar: „Update nötig (Ausfallschutz)“ | Ältere Gateway-Version | Gateway aktualisieren |
| „Selbsttest ‚Ausfallschutz‘ nicht bestanden“ | HA-Hook fehlt oder Uhrzeit falsch | Zeile „DHCP-Ausfallschutz“ im Selbsttest ansehen; Update + `docker compose up -d dhcp`; NTP einschalten |
| Partner bleibt bei „Dienst ‚dhcp‘ neu erstellen“ | Der Dienst `dhcp` stammt aus dem alten Image | Auf diesem Gateway `docker compose up -d dhcp` |
| „Adresse liegt im DHCP-Bereich“ | Das Gateway hat eine Adresse aus dem Bereich | Bereich verkleinern oder dem Gateway eine Adresse außerhalb geben |
| Partner bleibt bei „wartet auf den primary“ | Der primary läuft noch nicht mit dem Ausfallschutz | Einige Minuten warten; Zustand des primary prüfen |
| **„Abgleich gestört“**, beide online, standby „vergibt allein“ | Port 8647/TCP zwischen den Gateways blockiert | Firewall-Regel auf beiden Gateways, siehe oben |
| „Beide Gateways vergeben Adressen“ | Wie oben – sie erreichen sich nicht | Sofort Port 8647/TCP freigeben; notfalls Ausfallschutz ausschalten |
| „Zertifikat abgelehnt“ | Ein Gateway hat ein neues Zertifikat (neue Adresse, neu aufgesetzt), der Partner kennt es noch nicht | Beide Gateways neu starten; hilft das nicht, Ausfallschutz aus- und wieder einschalten |
| „Uhren weichen ab“ / „Abgleich beendet“ | NTP fehlt auf einem Gateway | NTP einschalten, danach `docker compose restart dhcp` auf beiden |
| Nach Ausfall des primary bekommen neue Geräte 30 s lang keine Adresse | So vorgesehen: der standby wartet 30 s, bevor er übernimmt | nichts tun |
| Backup-Knopf ist grau | primary oder standby sind noch erreichbar, oder beide erst kürzer als 2 Minuten weg | warten; der Grund steht unter dem Knopf |

### FAQ zum Ausfallschutz

**Merken die Geräte etwas, wenn ein Gateway ausfällt?** Kaum. Sie behalten ihre
Adresse; nur wer in den ersten 30 Sekunden eine neue braucht, wartet kurz.

**Warum nicht beide gleichzeitig antworten lassen (Lastverteilung)?** DHCP
erzeugt im Heimnetz kaum Last. Hot-standby ist einfacher und braucht keine
Aufteilung der Adressen.

**Kann ich mehr als drei Gateways einbinden?** Ein primary, ein standby, ein
backup. Weitere Gateways bleiben ohne DHCP-Rolle.

**Was passiert beim Update eines Gateways?** Der Gateway-Container startet neu,
Kea im Dienst `dhcp` läuft weiter – der Ausfallschutz merkt nichts.

**Wie schalte ich den Ausfallschutz ab?** Karte „DHCP“ › „Ausfallschutz
ausschalten“. Der primary vergibt danach wieder allein; standby und backup hören
auf. „Zurück an den Heimrouter“ beendet alles auf einmal.

**Welcher Port, welche Software?** Port 8647/TCP zwischen den Gateways, ISC Kea
mit dem HA-Hook (libdhcp_ha) im Modus hot-standby.

## Reservierungen und Gäste

- Eine **Reservierung** ist eine feste Adresse für ein Gerät, erkannt an seiner
  **MAC**. Reservierte Geräte bekommen die lange Lease-Zeit (Standard 3 Tage).
- Reservierungen dürfen im Bereich liegen oder außerhalb; nicht erlaubt sind
  die Adresse des Gateways und des Heimrouters, doppelte Adressen oder MACs.
- **Gäste** aus dem Netzwerk-Wächter („Gast (Besuch)“) werden genauso
  vorgeschlagen und in der Liste als „Gast“ markiert. Sie sind normale
  Reservierungen – ohne Besitzer, wie im Netzwerk-Wächter.
- Geräte mit **wechselnder MAC** bekommen keine verlässliche Reservierung.
  Wenn ein Handy immer dieselbe Adresse braucht, in seinen WLAN-Einstellungen
  für dein Heimnetz die „private Adresse“ ausschalten.
- Die Namen aus dem Netzwerk-Wächter erscheinen in der Lease-Liste.

## IPv6

GateControl vergibt nur **IPv4**. Der Heimrouter verteilt IPv6 weiter selbst
(Router-Ankündigung). Geräte mit IPv6 können also am Gateway vorbei ins
Internet und DNS-Server per IPv6 vom Heimrouter bekommen. Für den DNS-Filter
heißt das: Er wirkt auf IPv4 vollständig; wer auch IPv6 filtern will, prüft im
Heimrouter, welchen DNS er per IPv6 ankündigt. Ein eigenes IPv6 durch das
Gateway ist nicht vorgesehen.

## Fehlersuche

| Symptom | Ursache | Lösung |
|---|---|---|
| Schritt 1: „Keine feste Adresse: das Gateway bezieht seine Adresse per DHCP“ | Netzwerk des Gateways auf „Automatisch“ | Feste Adresse vergeben ([Anleitung](#feste-adresse-für-das-gateway)), „Erneut prüfen“ |
| Schritt 1: „ein DHCP-Client läuft auf dem Rechner (Port 68)“ | Eine Schnittstelle (oft WLAN oder eine zweite Netzwerkkarte) holt sich noch per DHCP eine Adresse | Alle Schnittstellen fest einstellen oder die überzählige abschalten |
| „Dienst ‚dhcp‘ fehlt“ | Alte compose-Datei ohne Dienst `dhcp` | compose-Datei erneuern, `docker compose --profile dhcp up -d` |
| „Dem Gateway fehlt das Volume ‚dhcp-data‘“ | Gateway-Dienst ohne Volume `dhcp-data` | compose-Datei erneuern, `docker compose up -d` |
| „DHCP-Server“ im Selbsttest „geht nicht: Port 67 belegt“ | Ein anderer DHCP-Dienst auf dem Host (DSM-Paket „DHCP Server“, dnsmasq, Pi-hole) | Diesen Dienst abschalten |
| Schritt 4: „Kein anderer DHCP-Server zu sehen“, obwohl der Heimrouter DHCP macht | Gateway in einem anderen Netz, Firewall blockt Port 67/68 | Netz und Firewall prüfen, sonst nicht weitermachen |
| Schritt 6 bleibt bei „Wartet: der Heimrouter vergibt noch Adressen“ | DHCP im Heimrouter noch an, oder ein anderes Gerät (Ersatzrouter, Repeater) verteilt Adressen | DHCP dort ausschalten |
| „Kea startet nicht: ein anderer DHCP-Server antwortet“ (kritisch) | Nach Neustart/Absturz antwortet ein fremder Server | Den fremden Server finden (die Karte nennt seine Adresse) und abschalten – oder „Zurück an den Heimrouter“ |
| „Kea lehnt die Einstellungen ab“ | Ungültige Kombination (selten) | Details in der Karte, Einstellungen korrigieren |
| „Das Heimnetz oder die Adresse des Gateways hat sich geändert“ | Neue feste Adresse oder anderes Netz | Zurück an den Heimrouter und neu einrichten |
| Ein Gerät bekommt keine Adresse | Bereich voll, Gerät noch mit alter Lease, WLAN-Problem | Bereich vergrößern, Gerät neu verbinden; Lease-Liste ansehen |
| Ein Gerät hat eine andere Adresse als früher | Keine Reservierung | Reservierung anlegen, Gerät neu verbinden |
| Portfreigabe im Heimrouter geht nicht mehr | Gerät hat eine neue Adresse | Reservierung mit der alten Adresse anlegen |

## FAQ

### Muss ich den Heimrouter wirklich umstellen?

Ja. Zwei DHCP-Server im selben Netz vertragen sich nicht. Deshalb startet das
Gateway seinen DHCP-Server erst, wenn der Heimrouter schweigt.

### Kann der Heimrouter als Reserve einspringen, wenn das Gateway ausfällt?

Nein. Ein Heimrouter mit ausgeschaltetem DHCP schaltet es nicht von selbst
wieder ein. Den Rückfall machst du von Hand (ein Schalter im Heimrouter). Mit
zwei Gateways springt das zweite ein – siehe
[Ausfallschutz](#mit-zwei-oder-mehr-gateways-ausfallschutz).

### Brauche ich dafür die Notleitung?

Nein. Die Adressvergabe geht auch ohne Notleitung. Beide ergänzen sich aber.

### Ändert sich etwas an meinen Portfreigaben?

Nicht, wenn die Geräte ihre Adresse behalten – dafür sind die Reservierungen
aus Schritt 3 da. Die Portfreigaben selbst bleiben im Heimrouter.

### Welche Software vergibt die Adressen?

ISC Kea DHCPv4 – im Image des Gateways, im eigenen Dienst `dhcp`.

### Was sieht GateControl von meinen Geräten?

Die Lease-Liste (Adresse, MAC, Name, Ablauf) – nur für Admins im Portal.
Benachrichtigungen nennen keine Adressen.

### Wo steht die Technik dahinter?

In [feature-home-dhcp.md](../feature-home-dhcp.md) (Vertrag Gateway ↔ Server,
Kea-Konfiguration, Schutzmechanismen). Die Prüfung von Hand steht im
[Testprotokoll](../testprotokoll-notleitung.md), Teil 3 (ein Gateway) und Teil 4
(Ausfallschutz).

Weiter mit [Kapitel 10: Haus-Failover](10-haus-failover.md) – ausgewählte Geräte
bleiben bei einem Festnetz-Ausfall über LTE online.
