# 7. FAQ und Fehlerbehebung

[← Bestehendes Gateway aktualisieren](06-gateway-aktualisieren.md) · [Inhaltsverzeichnis](README.md)

## Allgemein

### Wo finde ich die Protokolle?

**Server** (auf dem Server als root):

```bash
cd /opt/gatecontrol
docker compose logs --tail 200 gatecontrol
```

Das Protokoll der Updates steht in `/var/log/gatecontrol-update.log`. In der
Oberfläche gibt es außerdem „Logs & Monitoring“.

**Gateway auf der Synology:** Container Manager → „Container“ →
`gatecontrol-gateway-gateway-1` (bzw. `…-edge-1`, `…-mqtt-1`) → „Protokoll“.

**Gateway unter Linux/Docker:**

```bash
cd /opt/gatecontrol-gateway
sudo docker compose logs --tail 200 gateway
sudo docker compose logs --tail 200 edge
```

**Raspberry-Pi-Image** (per SSH):

```bash
journalctl -u gatecontrol-gateway -b
sudo docker compose --project-directory /opt/gatecontrol-gateway logs --tail 200 gateway
```

Ohne SSH: Karte in den PC stecken und `bootfs/gatecontrol/STATUS.txt` lesen.

**In GateControl:** Gateway öffnen → Reiter „Edge-Plugins“ → „Protokoll des
Gateways“; beim einzelnen Plugin „Protokoll“.

Das Protokoll der Gateway-Updates liegt auf dem Gerät in `gateway-state/update.log`.

### Darf ich Passwörter oder Dateien in Chats oder Tickets teilen?

Nein. Teile **nie** die `.env` des Servers, eine `gateway.env`, die
`gatecontrol-setup.zip` oder die `gatecontrol-gateway-nas.zip` – auch nicht
Ausschnitte. Sie enthalten Passwörter, Tokens und die Schlüssel des Tunnels.
Schwärze in Protokollen Passwörter, Tokens und Schlüssel, bevor du sie teilst.
Ist doch etwas nach außen gelangt: Admin-Passwort ändern und für das Gateway
eine neue Einrichtungsdatei erzeugen (die alte gilt dann nicht mehr).

### Letzten Passkey oder 2FA entfernt: Warum muss ich warten?

Entfernst du selbst deinen letzten Passkey bzw. deine 2FA, reicht dein Passwort
für heikle Dinge erst nach **24 Stunden** wieder. So kann niemand an deinem
offenen Browser erst den Schutz abschalten und dann alles ändern.

Bis dahin gesperrt sind:

- Fernwartung per SSH,
- Benutzerverwaltung: neue Administratoren, Rollen, Passwörter anderer,
  Zurücksetzen von 2FA und Passkeys,
- Einspielen von Sicherungen,
- Firmenanmeldung (Verzeichnis) einrichten oder ändern,
- API-Schlüssel mit Vollzugriff,
- beim KI-Assistenten: Pläne freigeben, die du nicht in derselben Anmeldung
  angefragt hast, und den Not-Aus aufheben.

Anmelden kannst du dich weiter, und dein eigenes Konto kannst du ändern.

**Tipp:** Neues Handy? Lege zuerst einen **zweiten Passkey** an und warte 24
Stunden, denn auch ein neuer zählt hier erst danach. Entferne dann den alten.

**Es eilt?** Ein **anderer Administrator** kann diese Dinge für dich tun. Setzt er
deine 2FA oder Passkeys zurück, statt dass du sie selbst entfernst, zählt dein
Passwort sofort.

### Wie aktualisiere ich ein Gateway?

In GateControl auf der Karte des Gateways „Update auf …“ klicken. Das braucht
das eingerichtete Auto-Update. Neue Funktionen, die mehr in der Compose-Datei
brauchen (Edge, Zwischenspeicher), musst du einmal von Hand nachtragen.
Alles dazu: [Kapitel 6](06-gateway-aktualisieren.md).

## Server

### „Der Server läuft in UTC“

Diese Meldung steht beim Gateway im Reiter „Funktionen“ (Karte „System“) bei
„Ortszeit“. Dem Server fehlt die Zeitzone.

1. Trage sie in die `.env` des Servers ein:

   ```bash
   cd /opt/gatecontrol
   echo 'TZ=Europe/Berlin' >> .env
   ```

2. Übernimm sie mit `docker compose up -d` (nicht `docker restart`).

**Prüfen:** `docker exec gatecontrol printenv TZ` zeigt `Europe/Berlin`. Die
Gateways übernehmen die Zeitzone beim nächsten Abruf ihrer Konfiguration.

### Warum die Zeitzone in die `.env` und nicht in die Compose-Datei?

Die `docker-compose.yml` des Servers gibt die `.env` an den Container weiter
(`env_file: .env`). Alle Einstellungen stehen so an einer Stelle, und die
Compose-Datei bleibt so, wie sie ausgeliefert wird. Nach einer Änderung an der
`.env` immer `docker compose up -d` ausführen – `docker restart` übernimmt neue
Werte nicht.

Beim Gateway trägst du keine Zeitzone ein. Es bekommt sie vom Server
(ab Gateway 1.22.0).

### „Auto-Update nicht eingerichtet“, obwohl der Zeitplan läuft

Meist liegen die Daten des Servers nicht im Ordner `/opt/gatecontrol/data`,
sondern in einem Docker-Volume (Installationen mit einer älteren
`docker-compose.yml`). Prüfe es:

```bash
docker inspect gatecontrol --format '{{range .Mounts}}{{.Type}} {{.Name}} {{.Source}}{{"\n"}}{{end}}'
```

- `bind … /opt/gatecontrol/data`: Die Daten liegen richtig. Prüfe den Zeitplan
  (`cat /etc/cron.d/gatecontrol-update`) und das Protokoll
  `/var/log/gatecontrol-update.log`.
- `volume gatecontrol_gatecontrol-data …` (oder ähnlich): Ein aktuelles
  `update.sh` erkennt das Volume selbst und arbeitet damit. Im Protokoll steht
  dann `NOTE: /data of 'gatecontrol' is the Docker volume …`. Ein altes
  `update.sh` holst du so: `cd /opt/gatecontrol && curl -fsSLO https://dl.activ8.dev/callmetechie/gatecontrol/latest/update.sh && chmod +x update.sh`.
  Auf Dauer einfacher ist der Umzug nach `./data` (nächster Abschnitt): Dann
  sichert auch das `tar`-Backup aus [Kapitel 2.10](02-server-einrichten.md#210-backup) die Daten mit.

### Server-Daten von einem Docker-Volume nach ./data umziehen

Ältere Installationen speichern die Daten im Docker-Volume `gatecontrol-data`
(Docker hängt den Projektnamen davor, z. B. `gatecontrol_gatecontrol-data`).
Die aktuelle `docker-compose.yml` nutzt den Ordner `./data`. Der Umzug dauert
etwa eine Minute; so lange ist der Server nicht erreichbar. Nichts wird
gelöscht: Das Volume bleibt als Rückfall liegen.

Alle Befehle auf dem Server als root, im Ordner mit der `docker-compose.yml`
(hier `/opt/gatecontrol`).

1. Den Namen und den Ort des Volumes merken:

   ```bash
   cd /opt/gatecontrol
   docker inspect gatecontrol --format '{{range .Mounts}}{{.Type}} {{.Name}} {{.Source}}{{"\n"}}{{end}}'
   ```

   Die Zeile mit `volume` nennt den Namen (z. B. `gatecontrol_gatecontrol-data`)
   und den Ort (z. B. `/var/lib/docker/volumes/gatecontrol_gatecontrol-data/_data`).
   Steht dort `bind … /opt/gatecontrol/data`, ist nichts zu tun.

2. Den Server anhalten:

   ```bash
   docker compose down
   ```

3. Die Daten kopieren (Rechte und Zeitstempel bleiben erhalten). Den Ort aus
   Schritt 1 einsetzen:

   ```bash
   mkdir -p data
   cp -a /var/lib/docker/volumes/gatecontrol_gatecontrol-data/_data/. data/
   ls data
   ```

   `ls data` zeigt unter anderem `gatecontrol.db` und den Ordner `wireguard`.

4. Die Compose-Datei umstellen. Ersetze sie durch die aktuelle oder ändere die
   eine Zeile:

   ```bash
   cp docker-compose.yml docker-compose.yml.bak
   sed -i 's#- gatecontrol-data:/data#- ./data:/data#' docker-compose.yml
   grep -n ':/data' docker-compose.yml
   ```

   `grep` zeigt `- ./data:/data`. Den Eintrag `gatecontrol-data:` unter
   `volumes:` am Dateiende darfst du stehen lassen.

5. Den Server starten:

   ```bash
   docker compose up -d
   ```

6. Prüfen:

   ```bash
   docker inspect gatecontrol --format '{{range .Mounts}}{{.Type}} {{.Source}}{{"\n"}}{{end}}'
   docker compose ps
   ```

   Die erste Zeile zeigt `bind /opt/gatecontrol/data`, `docker compose ps`
   zeigt `(healthy)`. Melde dich an: Routen, Peers und Gateways sind wie vorher da.

Geht etwas schief: `docker compose down`, `cp docker-compose.yml.bak docker-compose.yml`,
`docker compose up -d` – dann läuft der Server wieder mit dem Volume.

Erst wenn alles mindestens einen Tag läuft, darfst du das Volume löschen
(`docker volume rm gatecontrol_gatecontrol-data`, Namen aus Schritt 1).

### „event loop was blocked“ im Protokoll

Der Server hat einige Sekunden lang nichts anderes getan – in der Zeit warten
Gateways, Apps und die Weboberfläche. Die Zeile nennt, was in der Zeit lief:

- `tasks`: Hintergrundaufgaben (z. B. `plugins.mediaAreas`, `home.staleOffers`),
  Startschritte (`boot.*`), Anfragen (`GET /api/v1/…`, IDs als `:id`) und
  Plugin-Aufrufe (`plugin <id> <Aufruf>`) mit der Zeit, die sie den Server
  belegt haben, und Prozessstarts (`spawn <Programm>`). Einträge mit
  `(async)` oder `(still running)` liefen nur in der Zeit – sie können auch
  nur gewartet haben (auf ein Programm, das Netz); die Ursache steht meist
  davor, ohne Zusatz.
  Ein Eintrag `db <Anweisung>` ist eine Anweisung der Datenbank des Servers
  (ohne ihre Werte), in der er so lange gewartet hat – auf den Datenträger
  oder darauf, dass ein anderes Programm die Datenbank freigibt.
- `requests`: Anfragen und Plugin-Aufrufe, die in der Zeit offen waren –
  Kandidaten, wenn `tasks` nichts Passendes nennt. Die Zeit ist die Zeit
  **innerhalb der Blockade**: Ein Aufruf, der die ganze Blockade über offen
  war, steht mit genau ihrer Länge da – auch wenn er nur gewartet hat. Ein
  `db.query` eines Plugins nennt seine Anweisung ohne Werte
  (`plugin gatecontrol-mail db.query SELECT … WHERE user_id = ?`).
- `blockedBy`: `cpu` – der Server hat in der Zeit selbst gerechnet
  (`mainCpuMs` nahe `blockedMs`); `waiting` – er hat gewartet, meist auf die
  Platte oder den Arbeitsspeicher (`diskReads`, `majorFaults` hoch) oder weil
  kein Prozessorkern frei war (`processCpuMs`: alle Threads zusammen).

- `diskSyncMs`: wie lange der Datenträger zuletzt für einen kleinen
  Schreibvorgang gebraucht hat. `waiting` mit `diskSyncMs` ab etwa 50 ms: Der
  Server hat auf den Datenträger gewartet (siehe „Der Datenträger ist beim
  Schreiben langsam“).

Anweisungen eines Plugins, die 200 ms oder länger laufen, fasst das Protokoll
je Plugin für 5 Minuten in einer Zeile „slow plugin database statements“
zusammen: Anzahl (`slow`), davon Schreibvorgänge (`writes`), längste Zeit
(`maxMs`) und die häufigsten Anweisungen ohne Werte. Sie laufen in einem
eigenen Thread und halten den Server nicht an – lesen sie aber große Teile
der Datenbank, bremsen sie die Platte für alle. Sind es fast nur
Schreibvorgänge, liegt es am Datenträger, nicht am Plugin.

**Die Datenbank von außen ansehen** (`sqlite3` in einer Shell, ein
Sicherungsprogramm, das die Datei öffnet): Lesen stört nicht – große Abfragen
belegen aber denselben Datenträger. Ein Programm, das schreibt oder eine
Schreibtransaktion offen lässt (`BEGIN IMMEDIATE`, ein `UPDATE` ohne
`COMMIT`), hält den Server an: Jeder seiner Schreibvorgänge wartet dann bis
zu 5 Sekunden und schlägt mit „database is locked“ fehl; im Protokoll steht
`db <Anweisung>: 5000 ms`. Deshalb nur lesend öffnen und nichts offen lassen:
`sqlite3 -readonly data/gatecontrol.db` (im Ordner von GateControl), darin
zuerst `PRAGMA query_only=ON;`.
Für eine Kopie die Sicherung von GateControl verwenden, nicht die Datei
kopieren.

Die Aufgaben mit vielen Einträgen (Bereiche von Drive
auf einem Speicherziel, der Zwischenspeicher der Gateways mit tausenden
Vorschaubildern, Sicherungen) arbeiten in kleinen Stücken, und die Datenbank schreibt
ihr Protokoll in einem eigenen Thread zurück. Kommt die Meldung trotzdem
öfter, die ganze Zeile (mit `tasks`, `requests` und `blockedBy`) und die
Zeilen „slow plugin database statements“ daneben in ein Ticket kopieren.

### Der Datenträger ist beim Schreiben langsam

Oben in **Logs & Monitoring** steht: „Der Datenträger von GateControl ist beim
Schreiben langsam (Ø … ms je Schreibvorgang …)“. GateControl misst alle
2 Minuten, wie lange der Datenträger braucht, bis ein kleiner Schreibvorgang
wirklich gespeichert ist. Der Hinweis erscheint, wenn das über eine halbe
Stunde im Mittel 50 ms oder länger dauert, und verschwindet von selbst, wenn
es wieder schnell geht. Eine SSD braucht 1–5 ms, eine Festplatte 10–30 ms.

Jede Änderung – ein Gerät meldet sich, ein Kalender wird abgeglichen, ein
Schloss meldet seinen Zustand – wartet darauf. Seit 1.255.0 schreiben die
Plugins so, dass nicht mehr jede Änderung auf den Datenträger wartet; ihre
Datenbanken sichert GateControl im Hintergrund, eine nach der anderen, ohne
dass ein Schreibvorgang darauf wartet. Ein langsamer Datenträger bremst trotzdem Sicherungen, Updates und große Plugins.

Was hilft:

- den Ordner `/data` von GateControl auf eine **SSD** legen (bei einem NAS:
  ein SSD-Volume oder ein SSD-Cache für das Volume),
- **nicht** auf eine Netzwerkfreigabe (SMB/NFS), eine SD-Karte oder einen
  USB-Stick,
- **nicht** auf ein NAS-Volume, das gleichzeitig stark beschäftigt ist
  (Sicherungen, Datenträgerprüfung, RAID-Aufbau, Downloads, viele Kameras),
- bei einem NAS mit Festplatten: prüfen, ob gerade eine Datenträgerprüfung,
  ein RAID-Aufbau oder eine Sicherung läuft – dann ist der Hinweis
  vorübergehend.

Der Hinweis ist nur ein Hinweis – GateControl läuft weiter. Ausschalten lässt
sich die Messung mit `GC_DISK_PROBE=off`.

Was dabei verloren gehen kann: Die Datenbanken von GateControl und den
Plugins schreiben ihre Änderungen zuerst in ein Protokoll und bringen sie
regelmäßig gesammelt auf den Datenträger. Stürzt GateControl ab, geht nichts
verloren. Fällt der Strom aus, können die Änderungen der letzten Sekunden
(beim Server höchstens 30 s) fehlen – die Datenbank bleibt aber heil.

### „malformed request body“ im Protokoll

Jemand hat GateControl einen Inhalt geschickt, den es nicht lesen kann. Die
Zeile ist eine Warnung, kein Fehler des Servers: Die Anfrage bekam einen
4xx-Fehler (meist 400 `invalid_json`), nichts wurde ausgeführt. Sie nennt
Methode, Pfad, Adresse (`ip`), die Art (`type`) und die Länge des Inhalts
(`length`) – den Inhalt selbst nie, er ist oft ein Angriffsversuch.

- `entity.parse.failed`: kein gültiges JSON. Von einer fremden Adresse auf
  Pfade wie `/run`, `/api/…` oder `/` fast immer ein Scanner, der Lücken
  anderer Software sucht.
- `entity.too.large`: größer als erlaubt (1 MB, Gateway- und App-Aufrufe
  weniger).
- `encoding.unsupported` / `charset.unsupported`: eine Kodierung, die kein
  Programm von GateControl schickt.
- `request.aborted`: Die Verbindung brach ab, bevor der Inhalt da war (z. B.
  ein Handy im Funkloch).

Je Art steht höchstens eine Zeile in 5 Minuten im Protokoll; `repeated` sagt,
wie viele seit der letzten Zeile dazukamen. Ungültiges JSON und unbekannte
Kodierungen zählen für die IP-Sperre (Quelle „Durchsuchen unbekannter Adressen“) mit:
je zehn von einer Adresse ein Fehlversuch. Eigene Adressen,
das VPN und die Liste „Nie sperren“ zählen nie. Kommt die Zeile von einer
eigenen App oder einem Gateway, liegt der Fehler dort – dann die Zeile in ein
Ticket kopieren.

### Der Container startet nicht oder das Zertifikat kommt nicht

- `GC_ADMIN_PASSWORD is not set or still default`: In der `.env` steht noch
  `changeme`. Ein echtes Passwort eintragen, `docker compose up -d`.
- `127.0.0.1:53 is already bound`: Ein anderer DNS-Dienst läuft auf dem Server.
- `unable to fetch certificate`: Der A-Record zeigt noch nicht auf den Server
  oder Port 80 ist zu. Der Server versucht es von selbst wieder.

Ausführlich: [INSTALL.de.md §9](../../INSTALL.de.md#9-troubleshooting).

### Ein eigenes Programm erreicht guacd oder ClamAV von GateControl nicht mehr

guacd (Port 4822, für den Fernzugriff) und „ClamAV auf diesem Server“ (Port
3310) gehören zu GateControl: Nur GateControl selbst erreicht diese Dienste. Ein
eigenes Programm auf dem Server, das nicht als root läuft, bekommt dort keine
Antwort.

- **Am besten** richtest du für dein Programm einen eigenen Dienst auf einem
  anderen Port ein.
- **Abschalten** kannst du das mit `GC_LOCAL_SERVICES_GUARD=0` in der `.env`,
  danach `docker compose up -d`. Dann erreicht jedes Programm auf dem Server
  diese Dienste.

**Prüfen:** Unter „Sicherheit“ steht bei „Fernzugriff und Virenscanner auf dem
Server“, was gilt.

### GateControl ist nach einem Neustart nicht erreichbar: Port 443 belegt

Ein anderes Programm auf dem Server benutzt Port 443 oder 80, zum Beispiel
nginx oder Apache. GateControl versucht es von selbst weiter, solange der Port
belegt ist alle 30 Sekunden.

1. Sieh auf dem Server nach, welches Programm es ist:
   `sudo ss -ltnp 'sport = :443'`
2. Beende dieses Programm oder stelle dort einen anderen Port ein.
3. Warte eine Minute. Neu starten musst du nichts.

Steht im Protokoll des Containers (`docker logs gatecontrol`) nichts von einem
belegten Port, sagt es dort, was sonst fehlt. Nach einer Minute ohne Webserver
bekommen die Administratoren eine E-Mail, wenn E-Mails über knappe Ressourcen
oder über den Webserver eingeschaltet sind.

**Prüfen:** Die Anmeldeseite öffnet sich.

### Die IP-Sperre hat mich selbst ausgesperrt. Warum?

Unter **Einstellungen › Sicherheit › IP-Sperre** steht bei „Gerade gesperrt“
und im Protokoll der Grund, bei „Durchsucht unbekannte Adressen“ auch die fünf
häufigsten Namen und Wege (ohne Anfrageteil, Kennungen durch „…“ ersetzt).
Solange die Sperre läuft, kommst du über das VPN in GateControl und hebst sie
dort auf. Kurze Sperren enden nach 10 Minuten von selbst.

Was als Durchsuchen zählt: typische Suchpfade wie `/.env` sofort, sonst je zehn
**verschiedene** Wege, die es nicht gibt. Derselbe Weg zählt im Zeitfenster nur
einmal. Nicht gezählt wird, was angemeldete Personen und Geräte aufrufen, was
Dienste selbst mit 404 beantworten (fehlende Bilder) und was Browser und
Mail-Programme von allein fragen (`favicon.ico`, `autodiscover`).

Gateways und Apps mit gültigem Zugang erreichen GateControl auch von einer
gesperrten Adresse. Anmelden, Koppeln und Codes einlösen geht von dort nicht.
War von der Adresse in den letzten 7 Tagen ein Administrator angemeldet, kommt
schon bei einer kurzen Sperre eine Mitteilung.

### Fehlversuch mit einer fremden E-Mail-Adresse im Protokoll

Im Protokoll steht `Failed login for user: …` mit einem Namen oder einer
E-Mail-Adresse, die du nicht kennst und für die es kein Konto gibt. Das ist
fast immer ein automatischer Versuch mit Zugangsdaten aus einem Datenleck
(„Credential Stuffing“) – niemand hat dein Passwort, und es gibt kein Konto,
das betroffen wäre. In den Details steht dann `unknownUser: true`.

Die Kontosperre hilft hier nicht: Es gibt kein Konto, das gesperrt werden
könnte. Dafür ist die **IP-Sperre** da (Einstellungen › Sicherheit ›
IP-Sperre). Sie zählt Fehlversuche einer Adresse über alle Eingänge zusammen
und sperrt sie nach 10 Fehlversuchen in 10 Minuten. Ein unbekannter
Benutzername zählt dabei mehrfach – Einstellung **„Unbekannte Benutzernamen
zählen“**, voreingestellt **dreifach**. Mit 10 Fehlversuchen sperrt also schon
der 4. Versuch mit einem unbekannten Namen. Das gilt für den
GateControl-Login, den Login aus dem Portal, die Anmeldung in den Apps und
die Logins geschützter Routen – dort auch, wenn jemand einen E-Mail-Code für
eine Adresse anfordert, die für die Route nicht freigeschaltet ist. Ein
falsches Passwort zu einem bestehenden Konto, ein falscher zweiter Faktor und
ein falscher oder abgelaufener E-Mail-Code zählen einfach. Im Protokoll stehen
solche Fehlversuche einer Route als `route_auth_failed` mit Route, gekürzter
Adresse (`s***@example.com`) und IP.

Wer sich anmeldet, merkt keinen Unterschied: Die Antwort ist für unbekannte
und bekannte Namen gleich, so lässt sich nicht herausfinden, welche Konten es
gibt. Beim Login mit E-Mail-Code sieht jede Adresse denselben Satz: „Falls
diese Adresse für diese Seite freigeschaltet ist, haben wir Ihnen einen Code
geschickt.“ Nur die freigeschaltete Adresse bekommt wirklich eine Mail. Vertippst du dich selbst öfter beim Namen, stell die Einstellung auf
„doppelt“ oder „einfach“ oder trag dein Netz unter **„Nie sperren“** ein.
Adressen im VPN und im eigenen Netz werden ohnehin nie gesperrt.

**Prüfen:** In der Liste „Gerade gesperrt“ steht bei solchen Adressen
„Anmeldeversuche mit unbekannten Benutzernamen“.

### Ich habe die Anmeldung einer Webadresse geändert – wer muss sich neu anmelden?

Alle, die dort angemeldet sind, wenn du die E-Mail-Adresse, die Art der
Anmeldung, das Passwort oder den zweiten Faktor änderst oder die Dauer verkürzt.
Schaltest du nur „Anmeldung aus den GateControl-Apps erlauben“ aus, müssen sich
nur die neu anmelden, die über die App hineingekommen sind. Speicherst du ohne
solche Änderung oder verlängerst du die Dauer, bleibt jeder angemeldet.

- **Freigabe-Links gelten weiter.** Wie viele es sind, steht im Formular bei der
  Anmeldung. Beenden kannst du sie direkt darunter.
- **Schon offene Dauerverbindungen (WebSocket) laufen weiter,** bis die Seite
  neu geladen wird oder die Verbindung abbricht. Erst dann gilt die neue
  Anmeldung auch für sie. Das betrifft Seiten, die sich ständig selbst
  aktualisieren, zum Beispiel eine Haussteuerung.

### Gerät verloren, ausgeschaltet oder gelöscht – was gilt dann?

Ein Gerät und der Zugang seiner App gehören zusammen. Was du mit dem Gerät
machst, gilt immer für beides: die App **und** das VPN.

| Was du tust | Was passiert | Geht es wieder? |
|---|---|---|
| **Sperren** (Portal, „Meine Geräte“) oder Zugang **widerrufen** | Das Gerät kommt weder in die App noch ins VPN | Ja, nach neuer Einrichtung |
| Gerät **deaktivieren**, oder es läuft ab | Dasselbe, solange es aus ist | Ja, beim Aktivieren, ohne neue Einrichtung |
| Gerät **löschen** | Dasselbe, für immer | Nur als neues Gerät |
| **Konto deaktivieren** | Alle Geräte der Person sind aus | Beim Aktivieren gehen genau diese wieder an, ohne neue Einrichtung |
| **Person löschen** | Ihre Geräte werden ausgeschaltet, nicht gelöscht | Ja: unter „Peers / Clients“ mit dem Filter „Ohne Besitzer“ jemandem zuordnen, einschalten, App neu einrichten |

- **Neue Schlüssel:** Nach dem Sperren, Widerrufen oder Löschen einer Person bekommt
  ein Gerät neue Schlüssel, bevor es wieder angeht. Die alte Einrichtung gilt dann
  nicht mehr, auch keine gespeicherte WireGuard-Datei.
- **Bekommt eine andere Person das Gerät,** verliert es, was es über Zugriffslisten von
  Webadressen erreichen durfte. Der Dialog nennt die Adressen vorher. Bei derselben
  Person bleibt alles, auch nach einer Sperre. Gateways behalten ihre Freigaben immer.
  Frühere Wechsel kennt GateControl nicht. Sieh deshalb einmal nach: Öffne unter
  „Domains / Routen“ eine Adresse, unter „Wer darf zugreifen?“ stehen ihre Geräte.
- **Von Hand geschaltet** heißt: Es bleibt so, auch wenn das Konto wieder aktiviert
  wird oder die Person ins Verzeichnis zurückkommt.
- **Mehrere Personen an einem Gerät:** Es ist an, solange eine von ihnen aktiv ist.
- **„Das VPN hat es noch nicht übernommen“:** Die Änderung ist gespeichert, eine
  bestehende Verbindung kann aber kurz weiterlaufen. GateControl versucht es alle
  30 Sekunden weiter, bis dahin steht es im Dashboard unter „Probleme“.
- **Offener Einrichtungscode:** Ein Code für ein neues Gerät, den die Person gerade
  erzeugt hat, gilt bis zu zehn Minuten weiter, auch wenn du ein anderes Gerät von
  ihr sperrst. Mit dem Deaktivieren des Kontos verfällt auch er.
- **Offene Seiten:** Was in einer App oder einem Browser schon geladen ist, bleibt
  sichtbar, bis es neu geladen wird.
- **Mehrere Zugänge an einem Gerät:** Widerruft ein Administrator nur einen,
  bleibt das Gerät an, bis auch der letzte weg ist. Die Rückfrage sagt das.
- **Gateways** bleiben beim Deaktivieren oder Löschen einer Person immer an, denn
  daran hängen das Heimnetz und seine Webadressen.
- **App-Zugänge ohne Gerät und Geräte deaktivierter Konten:** Gibt es aus älteren
  Versionen noch solche, steht oben auf der Seite „Benutzer“ ein Hinweis mit einer
  Liste. Sieh sie durch und widerrufe oder schalte ab, was du nicht mehr brauchst.
  GateControl beendet nichts davon von selbst.
- **App-Zugang früher beendet, Gerät noch im VPN:** In älteren Versionen endete beim
  Sperren nur der Zugang der App. Solche Geräte stehen in derselben Liste. „Abschalten“
  nimmt sie aus dem VPN, und sie bekommen neue Schlüssel, bevor sie wieder angehen.
  Benutzt du das Gerät mit Absicht weiter, zum Beispiel mit einer WireGuard-Datei,
  drücke „Ist in Ordnung“.
- **Anmeldungen im Browser** des Geräts enden damit nicht, denn GateControl weiß
  dort nicht, welches Gerät es ist. Ist ein Gerät verloren, beende sie zusätzlich:
  - Verwaltung und „Mein Bereich“: Passwort ändern, oder „Benutzer“ → Person →
    „Anmeldung & Sicherheit“ → „Alle abmelden“.
  - Webadresse mit eigener Anmeldung: dort ein neues Passwort eintragen oder die
    Dauer verkürzen. Dann müssen sich alle neu anmelden.
  - Portal: gilt höchstens acht Stunden und endet auf dem Gerät mit dem Sperren.

### „Niemand kommt hinein, die Zugriffsliste ist leer“

Bei einer Webadresse ist die Liste erlaubter Geräte eingeschaltet, es steht aber kein
Gerät mehr darin. Dann lässt GateControl niemanden hinein. Früher galt eine leere Liste
als „keine Einschränkung“; solche Adressen sind seit dem Update zu.

1. Öffne die Weiterleitung über „Probleme“ im Dashboard.
2. Hake unter „Wer darf zugreifen?“ Geräte an, oder schalte die Zugriffskontrolle für
   Geräte aus. Ohne sie kommt jeder hinein, der die Adresse erreicht.

Eine Liste wird auch leer, wenn du ihr letztes Gerät löschst. Der Dialog nennt die
Adressen vorher. Für die Adresse von GateControl selbst gilt eine leere Liste nicht,
damit du dich nicht aussperrst: Jeder, der sie erreicht, kommt auf die Anmeldeseite.

**„Ohne Geräteschutz, bitte prüfen“:** Bei mindestens einer Webadresse war die
Geräteliste eingeschaltet, aber leer. Sie hat niemanden abgehalten und ist jetzt
ausgeschaltet. Jeder, der die Adresse erreicht, kommt bis zur Seite dahinter, auch wenn
dort Personen eingetragen sind. Vielleicht wurde das letzte Gerät der Liste gelöscht.
Hake Geräte an, wenn nur bestimmte hinein sollen. Ist es so gewollt, drücke unter
„Probleme“ auf „Ist so gewollt“.

**Prüfen:** Der Hinweis verschwindet unter „Probleme“, und die Adresse öffnet sich auf
einem Gerät aus der Liste.

### Was ist im Backup?

GateControl kennt fünf Sicherungen. Du findest alle unter „Einstellungen“ →
„Backups“:

| Datei | Wann sie entsteht | Was drin ist |
|---|---|---|
| `gatecontrol-v…-v…-….db` („Kopien vor Updates und vor dem Einspielen“) | vor jedem Update, das die Datenbank ändert | eine Kopie der Datenbank von GateControl, so wie sie vor dem Update war. Plugin-Daten sind nicht drin. Nur für den Notfall, Zurückspielen geht nur von Hand. |
| `gatecontrol-restore-v…-….db` (an derselben Stelle) | jedes Mal, bevor eine Sicherung eingespielt wird | eine Kopie der Datenbank von GateControl, so wie sie vorher war. Plugin-Daten und Zugänge für Claude Code sind nicht drin. Klappt die Kopie nicht, spielt GateControl nichts ein. |
| `gatecontrol-….json` („Lokale Backup-Dateien“) | automatisch nach Zeitplan oder mit „Backup jetzt erstellen“ | alles, was du zum Wiederherstellen brauchst: Geräte, Weiterleitungen, Benutzer, Einstellungen und die Plugins mit ihren Datenbanken und Dateien (bis 512 MB). Passwörter und Schlüssel bleiben verschlüsselt. |
| `gatecontrol-before-restore-….json` („Lokale Backup-Dateien“) | jedes Mal, bevor eine Sicherung eingespielt wird | dasselbe wie `gatecontrol-….json`. Damit kommst du über die Seite auf den Stand davor zurück. Manches holt nur die Kopie der Datenbank zurück, von Hand: weitere Heimnetz-Einstellungen wie Kameras, Drucker und WLAN-Wächter, Passkeys und verbundene Konten von Gateways und Personen, die in der eingespielten Sicherung fehlten. Die letzten zwei bleiben erhalten, geplante Backups werden dafür nie gelöscht. Klappt dieses Backup nicht, fragt die Seite, ob du nur mit der Kopie der Datenbank weitermachen willst. |
| `gatecontrol-….gcbk` („Außer Haus“) | nach jedem automatischen Backup, auf deiner NAS oder in der Cloud | dieselbe `.json`, gepackt und mit deiner Passphrase verschlüsselt – deshalb deutlich kleiner. Auf Wunsch mit dem Schlüssel von GateControl, damit ein neuer Server sie lesen kann. |

Auch die **Einstellungen im Heimnetz** stehen drin: Werbefilter mit Profilen und Zeiten, Geräte
mit Namen und Personen, Adressvergabe, Haus-Failover und Notleitung, ohne Passwörter. In den
lokalen Dateien ist das lesbar, die Kopien außer Haus sind verschlüsselt.

Beim Einspielen wählst du für jedes Heimnetz, was danach gilt:

- **„So lassen, wie es heute ist“** ist vorgewählt. Nichts ändert sich.
- **„Aus der Sicherung“:** Profile des Werbefilters und Geräte gelten sofort wieder wie damals.
  Die Vorschau nennt vorher, was wegfällt, was lockerer wird und welches Gerät dann jemand
  anderem gehört. Ob der Werbefilter an ist, bleibt wie heute. Der Stand von vorher lässt sich
  eine Woche lang zurückholen: „Gateways“ → dein Gateway → „DNS-Filter“.

**Adressvergabe, Haus-Failover und Notleitung** ändert das Einspielen nie von selbst. Waren sie
damals anders, entscheidest du danach: „Gateways“ → dein Gateway → „Notleitung & DHCP“ → „Aus der
Sicherung“. Dort steht, was sich ändert und was nicht mehr passt. „Übernehmen…“ stellt es so ein,
„Verwerfen“ lässt alles wie heute. Ein- oder ausgeschaltet wird dabei nichts. Die Notleitung gilt
erst drei Minuten auf Probe: Drückst du nicht „Passt so“, stellt GateControl von selbst zurück.
Bei der Adressvergabe und beim Haus-Failover übernehmen Geräte die Änderung nach und nach.

**Zurück zum Stand davor:** Spiele das Backup von vorher ein (`gatecontrol-before-restore-….json`)
und wähle im Heimnetz wieder „Aus der Sicherung“. Werbefilter und Geräte sind dann wie vorher.
Ausnahme: Gehörte ein Gerät an deinen Gateways verschiedenen Personen oder war eine Person gesperrt,
kann es danach jemand anderem gehören. Sieh dann kurz in der Geräteliste nach. Was du am Gateway
schon übernommen hattest, übernimmst du dort noch einmal zurück. War ein Gateway
zwischendurch weg, schaltest du Werbefilter, Adressvergabe, Haus-Failover und Notleitung dort
selbst wieder ein, zuerst die Adressvergabe: Das Haus-Failover braucht sie.

Ein Gateway, das es heute nicht gibt, bekommt Werbefilter und Geräte aus der Sicherung. Der
Werbefilter und alles andere bleibt dort aus, bis du es einschaltest.

**Nicht drin** sind:

- **WLAN-Wächter, Kameras und Drucker** im Heimnetz;
- die Dateien von Drive und Plugins auf einem **Speicherziel** (NAS, Cloud) –
  sie bleiben dort liegen, das Backup kennt nur ihre Liste;
- kurzlebige Daten wie Anmeldungen, Protokolle, Login-Versuche und
  Verkehrs-Statistiken;
- **Plugin-Medien** (Fotos, Belege …), außer du schaltest unter „Plugins“ →
  „Sicherheit & Upload“ „Plugin-Medien im Backup“ ein (bis 128 MB);
- Teile eines Plugins, die nicht mehr ins Backup passen oder sich nicht lesen
  ließen. Dann steht in der Liste „⚠ Nicht vollständig: …“ mit dem Namen des
  Plugins, und im Dashboard erscheint ein Eintrag unter „Probleme“. Lösche im
  Plugin, was du nicht mehr brauchst, und erstelle das Backup neu. Bis dahin
  das letzte vollständige Backup (ohne ⚠) herunterladen und aufheben. Vor dem
  Herunterladen bestätigst du mit Passkey oder 2FA-Code, ohne beides mit dem
  Passwort.

**Vor dem Einspielen:** Danach gilt alles so, wie es in der Datei steht. Geräte, die
du seitdem gelöscht hast, kommen damit wieder ins VPN. Lösche sie nach dem Einspielen
noch einmal. Gesperrte Geräte und Konten bleiben gesperrt, wenn GateControl sie in der
Sicherung wiedererkennt. Alle anderen nennt die Vorschau. Sie nennt auch, wer wieder
Administrator wird und was wieder aus dem Internet erreichbar ist. Geräte behalten ihren
Zugang von heute. Sagt die Seite, dass ein Gateway ohne Einstellungen fürs Heimnetz zurückkommt oder wegfällt, und vergibt es die Adressen,
schalte zuerst die Adressvergabe (DHCP) im Heimrouter ein.

Auf demselben Server bleiben Zeitregeln, Profile, Passkeys und verbundene Konten (etwa
Google), wie sie heute sind. Spielst du die Sicherung ein, weil jemand Fremdes Zugang hatte,
sieh danach die Passkeys und verbundenen Konten deiner Benutzer durch.

**Prüfen:** Unter „Lokale Backup-Dateien“ steht beim neuesten Backup kein ⚠;
beim Ziel außer Haus meldet „Wiederherstellung testen“ keine Warnung.

### „Auf dem Speicherziel liegen schon Dateien“

Liegen im Ordner eines Bereichs Dateien, die GateControl nicht kennt, fragt es
dich, bevor sie jemand sieht. Du erfährst nur Anzahl, Größe und das Datum der
neuesten Datei.

- **Dateien übernehmen:** Sie erscheinen im Bereich. Alle, die Zugriff darauf
  haben, sehen sie.
- **Beiseitelegen und leer beginnen:** Der Ordner bekommt auf dem Speicherziel
  einen anderen Namen mit dem heutigen Datum. Gelöscht wird nichts. Den Namen
  findest du danach unter dem Bereich.

Zeigt ein Bereich „Wartet auf deine Entscheidung“, hat GateControl die Dateien
erst später gefunden, etwa nach dem Einspielen eines älteren Backups oder weil
die NAS aus war. Bis du entscheidest, bleiben neue Dateien auf dem Server.
Achte so lange auf dessen freien Platz.

### „Dateien fehlen“ bei einem Speicherziel

GateControl sieht einmal in der Woche nach, ob alle verschlüsselten Dateien
noch auf dem Speicherziel liegen. Was dort fehlt und noch auf dem Server ist,
lädt es neu hoch. Gelöscht wird dabei nichts.

- **„… liegen weder auf dem Speicherziel noch auf diesem Server“:** Klicke auf
  **Namen ansehen**. Auf der NAS haben sie verschlüsselte Namen. Hole deshalb
  den ganzen Ordner des Plugins aus einer Sicherung deiner NAS zurück, ohne
  Vorhandenes zu überschreiben, und klicke auf **Jetzt prüfen**. Namen siehst
  du nur von deinen eigenen Dateien. Andere Personen finden ihre im Portal
  unter **Mein Profil**.
- **„Ist mir bekannt“:** Bis du das anklickst, behält der Server alle Kopien
  dieses Bereichs, auch wenn der Zwischenspeicher voll ist.
- **„Ist das richtige Laufwerk eingehängt?“:** GateControl findet dort keine
  einzige Datei. Prüfe zuerst das Laufwerk. Klicke erst dann auf **Laufwerk ist
  richtig, neu hochladen**, wenn es wirklich das richtige ist.

### Offsite-Backup auf eine NAS hinter dem VPN

Meldung beim Testen eines Ziels „Backups außer Haus“, z. B. `WebDAV PROPFIND
failed: connect ECONNREFUSED 89.163.231.212:5006`, darunter „Die Adresse zeigt
auf diesen GateControl-Server selbst“: Der Name der NAS
(`nas.example.com`) zeigt auf den GateControl-Server – von außen erreichst du
die NAS über eine Weiterleitung von GateControl, aber GateControl selbst
findet auf Port 5006 bei sich nichts.

So geht es (wie beim Speicherziel für Drive):

1. Einstellungen → Backups → Ziel bearbeiten (oder neu: WebDAV).
2. **Verbindung**: „Über ein VPN-Gerät“ und das Gateway im Heimnetz wählen
   (z. B. „Home Gateway (10.8.0.8)“), **Port** den WebDAV-Port der NAS
   (Synology: 5006 für https). Oder „Über eine Weiterleitung“ und eine
   L4-Weiterleitung auf die NAS – sie darf „nur intern“ bleiben.
3. Die **Adresse** bleibt `https://nas.example.com:5006/…`: Sie bestimmt Pfad,
   Host-Name und den Namen, gegen den das Zertifikat geprüft wird.
4. **Speichern.** Der Test danach merkt sich das Zertifikat der NAS
   („Zertifikat der NAS gemerkt“) – eine PEM-Datei brauchst du nicht mehr.
   Zeigt „Testen“ stattdessen „Die NAS weist sich mit einem eigenen
   Zertifikat aus“, klicke auf „Diesem Gerät vertrauen“.

Hast du die NAS schon als Speicherziel für Drive eingerichtet: oben im Dialog
„Speicherziel von Drive/Plugins übernehmen“ wählen. Adresse, Benutzer,
Verbindung und Zertifikat werden eingetragen, das Passwort beim Speichern
einmal kopiert. Gib in der Adresse einen eigenen Unterordner an
(z. B. `…/GateControl/Backups/`), damit die Backups nicht zwischen den Dateien
von Drive liegen. SMB, SFTP und S3 haben dieselbe Wahl „Verbindung“.

Änderst du später Adresse, Verbindung oder Benutzer, gib das Passwort neu ein:
GateControl schickt ein gespeichertes Passwort nur dorthin, wofür du es
eingegeben hast. Ein neues Zertifikat oder ein anderer Ordner ändert daran nichts.

### Der Lizenzserver ist nicht erreichbar – was passiert?

GateControl prüft die Lizenz täglich. Jedes Lizenz-Token gilt 7 Tage; ist der
Lizenzserver nicht erreichbar, läuft die Lizenz bis **14 Tage nach der letzten
erfolgreichen Prüfung** weiter. Das Dashboard warnt in dieser Zeit mit den
verbleibenden Tagen („Rückfall auf Community in N Tagen“), unter
„Einstellungen“ → „Lizenz“ steht das genaue Datum.

Danach gilt der Community-Plan. Peers und Routen über dem Limit werden dann
nur **ausgeschaltet, nicht gelöscht** – die neuesten zuerst, die Einstellungen
bleiben. Sobald die Lizenz wieder geprüft ist (oder eine neue aktiviert wird),
gehen sie **von selbst wieder an**. Dasselbe gilt, wenn eine Lizenz abläuft
oder widerrufen wird. Einen ausgeschalteten Eintrag, den du selbst wieder
einschaltest und später ausschaltest, lässt GateControl aus.

Die Adressen des Lizenzservers (`GC_LICENSE_SERVER`, `GC_LICENSE_SERVER_V2`,
`GC_LICENSE_JWKS_URL`) nehmen auch eine **kommagetrennte Liste mit Fallback**:
GateControl fragt die Adressen der Reihe nach und geht zur nächsten nur, wenn
eine nicht erreichbar ist (Netzfehler, Zeitüberschreitung, Serverfehler 5xx).
Lehnt der Lizenzserver die Lizenz ab (403) oder bittet er zu warten (429),
gilt diese Antwort – eine weitere Adresse wird dann nicht gefragt.
`GC_LICENSE_EOL_URL` ist schon eine solche Liste (dort wird jede Adresse
probiert, bis eine gültige Datei liefert). Ohne Eintrag gilt nur der
Lizenzserver ACTIV.8 (activ8.dev). Ändern musst du nichts. Steht in deiner
`.env` noch die frühere Standardadresse der Website, ersetzt GateControl sie
beim Start durch die ACTIV.8-Adresse (steht die schon in der Liste, fällt
die alte einfach weg); eigene Adressen und ihre Reihenfolge bleiben, das
Protokoll nennt die betroffenen Variablen. Passe die `.env` dann bei
Gelegenheit an.

### Woher kommen die Updates der Apps?

Der GateControl-Server holt die neuesten Versionen der Windows- und Android-Apps,
des Gateways, seine eigene Version und den Plugin-Katalog ausschließlich von
**ACTIV.8**, der Auslieferung des Herstellers. Ein GitHub-Token
(`GC_CLIENT_GITHUB_TOKEN`) wird nicht mehr gelesen. Ist ACTIV.8 nicht
erreichbar, zeigt GateControl „Update-Quelle nicht erreichbar“ und arbeitet mit
dem zuletzt bekannten Stand; einen Umweg über GitHub gibt es nicht. Die Apps
prüfen die Signatur jedes Updates weiterhin selbst.

### Produkt eingestellt: die Datei eol.json

Wird GateControl eines Tages eingestellt, stellt der Anbieter eine signierte
Datei `eol.json` bereit (Kundenkonto, Website, GitHub-Release). GateControl
schaut mit der täglichen Lizenzprüfung selbst nach und speichert sie. Du kannst sie
auch unter „Einstellungen“ → „Lizenz“ → „Produkt eingestellt (End of Life)“
hochladen oder als `/data/eol.json` ablegen (Pfad änderbar mit
`GC_LICENSE_EOL_FILE`). Angenommen wird nur eine vom Lizenzserver signierte
Datei.

Mit ihr gelten Lifetime-Lizenzen – Server und Plugins – ohne Lizenzserver
unbefristet; je nach Datei laufen auch Abos bis zu ihrem bezahlten Ende. Die
Lizenzseite zeigt dann „Produkt eingestellt – keine Updates mehr“. Die Lizenz
muss dafür vorher einmal online aktiviert worden sein. Technische Einzelheiten:
[Lizenz: sanfter Rückfall, Produkt-Ende](../feature-license-eol.md).

### „Upgrade nötig“ auf der Lizenzseite

Die Lizenz gilt für eine ältere Hauptversion (z. B. 1.x), installiert ist eine
neuere (z. B. 2.x). Bis zu einem Upgrade gilt der Community-Plan; nichts wird
gelöscht. Hol im Kundenkonto die Upgrade-Lizenz oder bleib bei der bisherigen
Hauptversion – danach ist alles wieder wie vorher.

### Wo ist die Seite „Interner DNS“ geblieben?

Die Seite gibt es nicht mehr. Der Name eines Geräts steht jetzt beim Gerät
selbst: unter „Geräte“ → „Peers / Clients“ auf der Karte, bei Gateways in der
Kopfzeile. Unter welcher Endung die Namen laufen, stellst du unter
„Einstellungen“ → „VPN & Netzwerk“ → „Namen im VPN“ ein; dort steht auch der
„Zustand der Namen“. Alte Lesezeichen auf die Seite landen dort. Das gilt ab
Server **1.271.0**. Mehr dazu:
[2.11 Namen im VPN](02-server-einrichten.md#211-namen-im-vpn).

### Ein Gerät benutzt „DNS-Server für Peers“ nicht

Die Einstellung steht unter „Einstellungen“ → „VPN & Netzwerk“. Sie gilt für alle
Geräte ohne eigene DNS-Server. Prüfe der Reihe nach:

1. **Steht dort „Gilt noch nicht für … Geräte“?** Dann drücke „Jetzt übernehmen“.
   Früher hat GateControl jedem Gerät beim Anlegen die Vorgabe des Servers fest
   eingetragen. Die Einstellung galt deshalb für diese Geräte nie.
2. **Hat das Gerät eigene DNS-Server?** Öffne unter „Peers / Clients“ das Gerät und
   leere das Feld „DNS-Server (Override)“, wenn es sich nach der Einstellung richten soll.
3. **Benutzt es die GateControl-App?** Sie übernimmt eine Änderung von selbst. Ein Gerät
   ohne App braucht eine neue WireGuard-Datei oder einen neuen QR-Code.

Gateways behalten immer die Vorgabe des Servers.

> **Mit Kindergeräten:** Trägst du andere DNS-Server als GateControl ein, gelten die Zeiten
> und Sperren aus dem DNS-Schutz im VPN nicht mehr. GateControl warnt dich vorher.

### Ein Gerätename im VPN wird nicht gefunden

1. Öffne „Einstellungen“ → „VPN & Netzwerk“ → „Zustand der Namen“. Steht bei
   „Dienst“ nicht „läuft“, starte den Server-Container neu
   (`docker compose restart` im Ordner des Servers).
2. Sieh unter „Geräte“ → „Peers / Clients“ nach, wie das Gerät heißt, und
   kopiere den Namen mit dem Knopf daneben. Steht dort „Kein Name im VPN“,
   vergib einen.
3. Auf einem Windows-Rechner mit der GateControl-App: Die neue Endung lösen
   die Apps ab GateControl Pro **1.85.0** und Community **1.49.0** auf. Mit
   einer älteren App nimm den Namen mit `gc.internal` am Ende oder aktualisiere
   die App. Die Android-App braucht kein Update.
4. Steht am Namen „veraltet“, stammt er aus einer zurückgespielten Sicherung.
   Er gilt weiter. Sobald sich das Gerät wieder meldet, verschwindet der Hinweis.
   Heißt das Gerät `wpad` oder `isatap`, gib ihm einen anderen Namen: Diese
   beiden sind gesperrt.

5. Der Name wird gefunden, aber es antwortet nichts? Dann ist es
   wahrscheinlich der Name eines Gateways. Ihn erreicht nur der Server; die
   Oberfläche weist unter dem Namen darauf hin. Für das NAS, den Drucker oder
   die Kamera hinter dem Gateway leg unter „Dienste“ → „Domains / Routen“ eine
   Route an, mit dem Gateway als Ziel und der Adresse des Geräts im Heimnetz.
   Mehr dazu: [2.11 Namen im VPN](02-server-einrichten.md#211-namen-im-vpn).

**Prüfen:** Auf einem Gerät im VPN antwortet `ping` auf den kopierten Namen.

### Der Browser warnt bei `home.gc.internal`

Für Namen wie `home.gc.internal` stellt keine Zertifizierungsstelle ein
Zertifikat aus. Der Server nimmt deshalb ein eigenes Zertifikat, dem der
Browser erst vertraut, wenn du es auf dem Gerät bestätigst. Das ist im VPN
unbedenklich, aber lästig.

Abhilfe: Wähle unter „Namen im VPN“ eine eigene Domain und richte unter
„Einstellungen“ → „VPN & Netzwerk“ → „Zertifikat für die Namen“ ein Zertifikat
für die Zone ein. Dann läuft das Portal unter `home.vpn.example.com` mit einem
Zertifikat, dem jeder Browser vertraut; die Apps (Android, Windows Pro ab
1.85.0, Community ab 1.49.0) öffnen es von selbst dort. Welche Namen das
Zertifikat nutzen, steht in der Karte unter „Genutzt von“. Mehr dazu:
[2.12 Gültiges Zertifikat für die Namen im VPN](02-server-einrichten.md#212-gültiges-zertifikat-für-die-namen-im-vpn).

### „Testen“ beim Zertifikat für die Namen schlägt fehl

Die Karte zeigt beim fehlgeschlagenen Punkt, was der Anbieter gemeldet hat.

1. **Anmelden beim Anbieter:** Die Zugangsdaten wurden abgelehnt. Prüf sie im
   Kundenportal des Anbieters; bei INWX mit 2FA gehört das 2FA-Geheimnis dazu.
2. **Zone gefunden:** Die öffentlichen DNS-Server kennen die Domain nicht, oder
   bei einer Weiterleitung fehlt der CNAME-Eintrag
   `_acme-challenge.vpn.example.com` noch. Neue Einträge brauchen beim Anbieter
   oft einige Minuten.
3. **Testeintrag geschrieben:** Der Zugang darf den Eintrag nicht anlegen.
   Begrenzte Tokens müssen `_acme-challenge…` mit Typ TXT erlauben.
4. **Öffentlich sichtbar:** Der Eintrag kam in 10 Minuten nicht bei allen
   Nameservern an. Versuch es noch einmal und stell unter „Erweitert“ eine
   längere Wartezeit ein.
5. **Testeintrag gelöscht:** Lösch den Eintrag mit dem Testwert `gc-test-…`
   beim Anbieter von Hand.

**Prüfen:** Alle fünf Punkte haben einen Haken.

## Gateway einrichten

### Der Assistent wartet nach 10 Minuten immer noch

- **Synology:** Läuft das Projekt im Container Manager? Liegt `gateway.env` im Ordner `config`? Protokoll von `…-gateway-1` ansehen.
- **Raspberry Pi:** Liegt die Einrichtungsdatei in `bootfs/gatecontrol/`? Hat der Pi Netz? `STATUS.txt` lesen.
- **Linux:** `sudo docker compose ps` und `sudo docker compose logs gateway`.
- **Proxmox:** Der Kopplungscode gilt 10 Minuten. Neuen Code erzeugen und den Befehl erneut ausführen.

Hast du die Einrichtungsdatei mehrmals heruntergeladen? Dann gilt nur die
letzte. Nimm genau diese.

### „Bind mount failed: … does not exist“ (Synology)

Die Compose-Datei bindet einen Ordner ein, den es auf der NAS nicht gibt. Der
Container Manager der Synology legt fehlende Ordner nicht selbst an.

1. Lies in der Meldung, welcher Ordner fehlt (meist `gateway-cache` oder `gateway-state`).
2. Leg ihn in der File Station in `docker/gatecontrol-gateway` an.
3. Starte das Projekt neu.

Das NAS-Paket aus dem aktuellen Assistenten bringt `config/`, `gateway-state/`
und `gateway-cache/` schon mit.

**Prüfen:** Das Projekt startet ohne Meldung, alle drei Container laufen.

### „Your kernel does not support PIDs limit …“ (Synology)

Die ganze Meldung lautet „Your kernel does not support PIDs limit capabilities
or the cgroup is not mounted. PIDs limit discarded.“ Sie kommt bei
`docker compose up` oder im Container Manager, zum Beispiel wenn du die
Compose-Datei erneuerst ([6.3](06-gateway-aktualisieren.md#63-synology-compose-datei-erneuern)).

Harmlos. Die Compose-Datei setzt für die Container `edge`, `mqtt` und – wenn
gewählt – `kameras` und `office` eine Prozess-Grenze (`pids_limit`). Das ist ein
zusätzlicher Schutz: Ein Container kann nur eine bestimmte Zahl an Prozessen
starten, zum Beispiel wenn ein fehlerhaftes Plugin immer neue anlegt. Dem
Kernel der Synology fehlt dafür der pids-Controller. Docker lässt die Grenze
weg und startet die Container normal.

Die übrigen Schutzschichten bleiben: `edge` und `office` laufen ohne Netzwerk,
alle vier mit schreibgeschütztem Dateisystem (`read_only`), ohne Rechte
(`cap_drop: ALL`, `no-new-privileges`) und mit einer Speichergrenze
(`mem_limit`). `kameras` und `office` bekommen außerdem einen kleineren
CPU-Anteil als das Gateway. Du musst nichts tun.

**Prüfen:** Im Container Manager laufen die Container, und der Reiter
„Edge-Plugins“ zeigt „Verbunden seit …“.

### „/dev/net/tun“ fehlt (Synology)

Das Gateway braucht auf der Synology das Gerät `/dev/net/tun`. Fehlt es, startet
der Container `gateway` nicht und die Meldung nennt `/dev/net/tun` – die
Einrichtungsseite gibt es dann noch nicht. DSM stellt das Gerät bereit, sobald
das Modul `tun` geladen ist. Das geht ohne SSH:

1. „Systemsteuerung“ → „Aufgabenplaner“ → „Erstellen“ → „Ausgelöste Aufgabe“ →
   „Benutzerdefiniertes Skript“.
2. Benutzer `root`, Ereignis „Hochfahren“.
3. Befehl: `insmod /lib/modules/tun.ko`
4. Aufgabe markieren und „Ausführen“ wählen.
5. Das Projekt im Container Manager starten.

Mit dem Ereignis „Hochfahren“ übersteht das einen Neustart der NAS. Per SSH
geht auch `sudo insmod /lib/modules/tun.ko`.

**Prüfen:** Das Projekt startet, der Container `gateway` läuft.

### Die Einrichtungsseite des Gateways öffnet sich nicht

Die Seite `http://<Adresse des Gateways>:8642` gibt es nur im Heimnetz.

1. Bist du im selben Netz wie das Gateway (nicht über VPN, nicht mobil)?
2. Stimmt die Adresse? Es ist die Adresse der Synology bzw. des Rechners im
   Heimnetz, mit `http://` und Port `8642`.
3. Läuft der Container `gateway`?
4. Ist das Gateway schon verbunden und „Statusseite im Heimnetz“ für dieses
   Gateway ausgeschaltet? Dann antwortet dort nichts
   ([Kapitel 5](05-funktionen.md#statusseite-im-heimnetz)).
5. Meldet der Browser „421“? Dann öffne die Seite mit der IP-Adresse statt
   mit einem Namen.

**Prüfen:** Die Seite zeigt „Mit GateControl verbinden“ oder „Verbunden“.

### Die Einrichtungsseite sagt „Ordner config nicht beschreibbar“

In der Compose-Datei steht noch `./config:/config:ro`. Entferne das `:ro` und
erstelle das Projekt neu – oder nimm die aktuelle Compose-Datei aus GateControl
([Kapitel 6](06-gateway-aktualisieren.md)). Ein Gateway, das schon mit einer
`gateway.env` läuft, muss nichts ändern: Es läuft weiter, nur „Zugang erneuern“
braucht dort wie bisher eine neue Datei.

## Gateway im Betrieb

### Gateway offline

Das Gateway meldet sich nicht mehr beim Server.

1. Hat das Gerät Strom und Netz? Kommt es ins Internet?
2. Läuft der Container `gateway`? (Protokolle: [oben](#wo-finde-ich-die-protokolle).)
3. Erreicht das Gerät den Server unter deiner Domain und Port 51820/UDP?

**Prüfen:** Die Karte unter „Gateways“ zeigt das Gateway wieder als online.

„Startet neu“ statt „Offline“: Das Gateway hat sich ordentlich beendet (Neustart
des Containers oder des Geräts) und wird für zehn Minuten zurück erwartet.

Was Besucher in der Zeit sehen: Die Routen eines Gateways ohne Pool zeigen die
Seite „Home Gateway ist offline“, sobald es nicht mehr antwortet. Mit dem
ersten Lebenszeichen des Gateways ist die Seite wieder weg und die Routen
laufen normal. In einem Pool springt stattdessen die Reserve ein.

### Gateway „degradiert“

Das Gateway ist verbunden, sein Selbsttest meldet aber ein Problem. Den Grund
nennt die Karte „Zustand“ in der Übersicht des Gateways.

Am häufigsten: Das Gateway kann den Listen-Port einer TCP-Route nicht
öffnen. Dort steht dann die Route, der Port und der Grund:

- **Port belegt:** Auf dem Gerät des Gateways nutzt schon ein anderer Dienst
  diesen Port. Wähle in der Route einen anderen Listen-Port.
- **Keine Berechtigung:** Wähle einen Listen-Port ab 1024.
- **Tunnel-Adresse nicht bereit:** Das Gateway versucht es mit jedem Heartbeat
  erneut; das gibt sich meist von selbst.

Im Pool gilt das auch für die Reserve: Sie bekommt die Routen ihres Partners
und öffnet deren Ports ebenfalls. Der Zusatz „(Reserve für …)“ sagt, wem die
Route gehört.

Kein Problem ist der Hinweis „Das Ziel ist dieses Gateway selbst und der
Zieldienst belegt Port …“: Zeigt eine Route auf das Gerät des Gateways und
hat denselben Listen- und Zielport, antwortet der Dienst dort direkt. Das
Gateway bleibt „online“.

Steht nur „Der Selbsttest des Gateways meldet ein Problem“ da, meldet das
Gateway den Grund noch nicht – aktualisiere es
([Kapitel 6](06-gateway-aktualisieren.md)).

**Prüfen:** Nach dem Ändern der Route zeigt die Karte unter „Gateways“ das
Gateway innerhalb einer Minute wieder als online.

### „Edge-Dienst fehlt“

In der Compose-Datei des Gateways fehlen die Dienste `edge` und `mqtt`. Bring
sie mit [Kapitel 6](06-gateway-aktualisieren.md) auf den aktuellen Stand – am
schnellsten mit dem Knopf „Nur docker-compose.yml herunterladen“ unter der
Meldung (keine neuen Schlüssel). Beim
Raspberry-Pi-Image steht `EDGE=off` in `settings.txt` – auf `EDGE=on` ändern
und neu starten. Mehr: [Kapitel 4](04-edge-und-smart-home.md#edge-dienst-fehlt).

Steht dort stattdessen „Kein Edge-Container auf diesem Gateway“, läuft das
Gateway als Proxmox-Container ohne Docker ([Kapitel 3.5](03-gateway-einrichten.md#35-proxmox)).
Dort gibt es keine Compose-Datei zu erneuern: Edge-Plugins und der MQTT-Broker
brauchen ein Gateway mit Docker, zum Beispiel in einer VM.

### „Compose-Datei veraltet“ / „Netzgrenze fehlt“ / xt_owner

Die Compose-Datei stammt von vor Gateway 1.23.0: Der Edge-Container läuft
dort noch im Netz des Hosts und braucht Firewall-Regeln, für die der
Synology-Kernel das Modul `xt_owner` bräuchte. Ein Modul per SSH zu laden ist
nicht mehr nötig – lade unter der Meldung mit „Nur docker-compose.yml
herunterladen“ die aktuelle Datei, in der der Edge-Container gar kein Netz hat
(bei „Netzgrenze fehlt“ vorher das Gateway aktualisieren). Mehr:
[Kapitel 4](04-edge-und-smart-home.md#compose-datei-veraltet).

### „Edge erreicht GateControl nicht“

Der Edge-Container läuft, kommt aber nicht zum Server. Steht vor GateControl
ein weiterer Reverse Proxy (nginx, Traefik, CDN), muss er WebSocket-Verbindungen
zu `/api/v1/gateway/edge/ws` durchlassen. Mehr:
[Kapitel 4](04-edge-und-smart-home.md#edge-erreicht-gatecontrol-nicht).

### Eigener Proxy oder Tunnel vor GateControl

Nginx, Traefik, ein CDN oder cloudflared können vor GateControl stehen. Leite
sie an `https://<Server>:443` weiter, nicht an Port 3000.

- **Was weiter geht:** Anmelden, Webadressen und die Apps.
- **Was über den Proxy nicht geht:** alles, was eine Adresse im VPN verlangt.
  Dazu gehören das Portal und der Zugang für Claude
  Code. GateControl sieht dort nur den Proxy und glaubt einer Adresse, die er
  nennt, nur für Protokoll, Sperren und das Heimnetz. Öffne GateControl dafür
  über das VPN.
- **Port 3000** ist nur auf dem Server selbst offen, etwa für eine
  Überwachung mit `/health`. Zeigt dein Tunnel noch dorthin, läuft er weiter.
  Fehlversuche beim Anmelden zählen dort aber für alle zusammen, und den Namen
  aus `X-Forwarded-Host` beachtet GateControl dort nicht mehr.
- Die Verwaltung des Webservers ist nur im Container erreichbar.

### Zwischenspeicher: „Ordner nicht beschreibbar“

Das Gateway kann nicht in seinen Ordner `/cache` schreiben.

1. Steht in der Compose-Datei die Zeile `${GC_CACHE_DIR:-./gateway-cache}:/cache`?
   Wenn nicht: [Kapitel 6](06-gateway-aktualisieren.md).
2. Gibt es den Ordner `gateway-cache` neben der Compose-Datei (bzw. den Ordner aus `GC_CACHE_DIR`)?
3. Raspberry Pi: Ist der USB-Datenträger aus `CACHE_DIR` beim Start eingehängt?

**Prüfen:** Im Reiter „Zwischenspeicher“ steht „aktiv“.

### DNS-Filter: „Port 53 belegt“

Auf dem Gerät des Gateways läuft schon ein anderer DNS-Dienst (z. B. das Paket
„DNS Server“ der Synology, Pi-hole oder systemd-resolved). Beende ihn oder leg
ihn auf eine andere Adresse. Das Gateway erzwingt nichts und versucht es jede Minute neu.

### Nach dem Abschalten des DNS-Filters geht das Internet nicht mehr

Im Router steht noch das Gateway als DNS-Server. Leere das Feld im Router und
schalte das WLAN der Geräte einmal aus und wieder ein.

### „LAN-Erkennung ist im aktuellen Plan nicht aktiviert“

Die Karte „Erkannte Geräte“ (Reiter „Netzwerk“) und die Gerätevorschläge beim
Anlegen einer Route gehören zur Lizenzfunktion „LAN-Erkennung“. Ohne sie bleibt
die Liste leer und der Scan-Knopf aus – das ist kein Fehler des Gateways. Der
Netzwerk-Wächter im selben Reiter hängt nicht davon ab.

### Mein Heimnetz hat nur IPv6 – was geht?

Ein Gateway ohne private IPv4-Adresse funktioniert für Routen (auch zu Zielen
mit IPv6-Adresse), den DNS-Filter, den Zwischenspeicher, die Lokale KI im
Heimnetz und den USV-Status (Adresse wie `fd00::10`). „Zu Hause“ erkennt
GateControl dann über die privaten IPv6-Adressen (`fd…`): Der Router muss
solche ULA-Adressen verteilen (bei der FRITZ!Box in den IPv6-Einstellungen des
Heimnetzes: „Unique Local Addresses (ULA) immer zuweisen“), das Gateway meldet
sein ULA-Netz, und die App schickt ihre eigene ULA-Adresse mit. Der Server
wertet das ab dieser Fassung aus; eine App, die nur IPv4-Adressen mitschickt,
gilt in einem reinen IPv6-Netz weiter als unterwegs.

Auch Pools gehen: Fällt ein Gateway aus, dessen Route auf einen Dienst des
eigenen Rechners zeigt (`127.0.0.1`), leitet die Reserve an seine private
IPv6-Adresse weiter – dafür braucht die Reserve eine Gateway-Fassung, die
„Heimnetz nur mit IPv6“ kennt, sonst zeigt die Route bis zur Rückkehr die
Wartungsseite. Gateways mit gemeinsamem ULA-Netz schlägt GateControl als
Pool-Partner vor. Unter „Gerät & Software“ steht bei „Heimnetz“ die
ULA-Adresse und – wenn das Gateway ihn meldet – sein Name im Heimnetz
(z. B. `pi-keller.local`); die Einrichtungsseite erreichst du dann unter
`http://[fd00::…]:8642`.

Nur mit IPv4 arbeiten weiterhin: Netzwerk-Wächter, Anwesenheit im WLAN und
LAN-Erkennung (sie durchsuchen ein IPv4-Subnetz), die Internetqualität
(Messziele und Router über IPv4), MQTT-Broker und Edge-Plugins im Heimnetz,
Wake-on-LAN, Drucken & Scannen und Kameras. Schalte sie in einem reinen
IPv6-Netz aus – die Internetqualität würde sonst einen Dauerausfall melden.

### Eine UDP-Route über ein Gateway kommt nicht an

Steht am Eintrag „wirkt noch nicht“, kann das Gateway (bzw. kein Gateway des
Pools) noch kein UDP – UDP leitet das Gateway erst ab Version 1.40.0 weiter.
Aktualisiere das Gateway; danach wirkt der Eintrag ohne weiteren Schritt
([Kapitel 5](05-funktionen.md#routen-über-ein-gateway-oder-einen-pool)).
Kommt trotzdem nichts an: Antwortet der Dienst im Heimnetz wirklich auf UDP am
Zielport? Broadcast und Multicast (LAN-Suche, mDNS, SSDP) gehen über eine
UDP-Route nicht.

## DNS-Schutz

### DNS-Schutz: Eine Seite wird fälschlich gesperrt

Öffne „Einstellungen“ → „Plugins“ → „DNS-Schutz“ → „Listen & Ausnahmen“ →
„Domain prüfen“, trag die Adresse ein und wähle das Gerät oder Profil. Das
Ergebnis nennt die Liste oder den Eintrag, der sperrt. Mit „Für alle erlauben“
(oder „Nur im Profil … erlauben“) legst du eine Ausnahme an. Für den Moment
hilft „Unterbrechen“ – der Schutz schaltet sich von selbst wieder ein.
Mehr in [Kapitel 5, DNS-Schutz](05-funktionen.md#dns-schutz).

### DNS-Schutz: Ein Gerät wird nicht gefiltert

Sieh im Reiter „Geräte“ des Plugins nach:

1. **„Eigener DNS“:** Das Gerät hat einen eigenen DNS-Server eingetragen –
   entferne ihn unter „Peers“ am Gerät.
2. **„Ausgenommen“:** Nimm es über „Profil ändern“ wieder auf.
3. „Privates DNS“ in Android oder ein Browser mit eigenem DNS umgeht den
   Filter. Dagegen hilft „Fremden DNS und DoT sperren“ (Reiter
   „Einstellungen“), nicht aber gegen DNS über HTTPS.

Gefiltert werden nur Geräte, die per VPN verbunden sind. Im Heimnetz ohne VPN
ist der DNS-Filter des Gateways zuständig.

### DNS-Schutz: Was passiert, wenn der Filter ausfällt?

Das Internet der Geräte läuft ungefiltert weiter. Der Server schaltet in wenigen
Sekunden auf die normalen DNS-Server zurück und versucht es alle 2 Sekunden
erneut; antwortet der Filter wieder, filtert er von selbst weiter. Solange steht
im Dashboard und in der Übersicht des Plugins ein roter Hinweis („Rückfall“).
„Filter-Dienst neu starten“ hilft, wenn er hängt.

### Die Pi-hole-Anbindung wurde entfernt – was nun?

Seit Version 1.268.0 bindet GateControl Pi-hole nicht mehr an. Beim Update
passiert nichts Gefährliches: Die VPN-Geräte nutzen wieder die normalen
DNS-Server und lösen Namen weiter auf – nur gefiltert wird nicht mehr, bis du
den DNS-Schutz einschaltest. Die gespeicherten Pi-hole-Einstellungen und
Zugangsdaten sind gelöscht.

1. Installiere das Plugin „DNS-Schutz“ („Einstellungen“ → „Plugins“).
2. Richte es ein ([Kapitel 5, DNS-Schutz](05-funktionen.md#dns-schutz)). Die
   Listen von Pi-hole werden nicht übernommen; deine Ausnahmen trägst du unter
   „Immer erlaubt“ ein.
3. Dein Pi-hole selbst bleibt unberührt. Du kannst es ausschalten oder für das
   Heimnetz weiterlaufen lassen.
