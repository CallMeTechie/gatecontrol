# Installationsanleitung

> **Neu hier?** Das [Handbuch](docs/handbuch/README.md) erklärt Server- und Gateway-Einrichtung Schritt für Schritt, auch für Nicht-Profis – mit FAQ. Dieses Dokument ist die ausführliche technische Referenz dazu.

Dies ist die vollständige, Schritt-für-Schritt-Anleitung zur Installation von GateControl. Sie geht von einem frischen Linux-Host mit Root-Zugang ohne bestehendes GateControl-Setup aus. Bestehende Installationen, die auf das empfohlene Verzeichnislayout umziehen möchten, finden die Anleitung in **[§12 Migration bestehender Installationen](#12-migration-bestehender-installationen)**.

Für eine Einzeiler-Zusammenfassung siehe die Quick-Start-Sektion in der [README.de](README.de.md). Dieses Dokument deckt den kompletten Ablauf von DNS bis zum ersten Login ab.

---

## Inhaltsverzeichnis

1. [Voraussetzungen](#1-voraussetzungen)
2. [Verzeichnislayout](#2-verzeichnislayout)
3. [Setup-Dateien herunterladen](#3-setup-dateien-herunterladen)
4. [`.env` konfigurieren](#4-env-konfigurieren)
5. [Erster Start](#5-erster-start)
6. [Erster Login](#6-erster-login)
7. [Erster Peer und erste Route](#7-erster-peer-und-erste-route)
8. [Installation verifizieren](#8-installation-verifizieren)
9. [Troubleshooting](#9-troubleshooting)
10. [Backup und Restore](#10-backup-und-restore)
11. [Updates](#11-updates)
12. [Migration bestehender Installationen](#12-migration-bestehender-installationen)

---

## 1. Voraussetzungen

### Hardware

| Ressource | Minimum | Empfohlen |
|---|---|---|
| CPU | 1 vCPU | 2 vCPU |
| RAM | 1 GB | 2 GB |
| Platte | 20 GB | 40 GB (mehr für ausführliche Activity-Logs und Caddy-Access-Logs) |

### Software

- **Betriebssystem:** Moderne Linux-Distribution (Debian 11+, Ubuntu 22.04+, Fedora, Rocky, Alma, Alpine). Getestet auf Debian 13.
- **Docker Engine:** 24.0 oder neuer
- **Docker Compose:** v2 (seit Docker Engine 23.0 integriert)
- **WireGuard-Kernelmodul:** auf den meisten modernen Kernels vorhanden. Der Container bringt kein externes Install mit, aber WireGuard-Capabilities (`NET_ADMIN`) müssen dem Container gewährt werden können.

### DNS

Bevor der Container gestartet wird, muss **ein DNS-A-Record** (optional zusätzlich AAAA für IPv6) auf die öffentliche IP des Hosts zeigen:

```
gate.example.com.   IN  A   198.51.100.42
```

GateControl nutzt diesen Namen für zwei Zwecke:

- **Admin-UI** via `GC_BASE_URL` — Caddy fordert automatisch beim ersten Start ein Let's-Encrypt-Zertifikat dafür an.
- **WireGuard-Endpunkt**, falls du zusätzlich `GC_WG_HOST=gate.example.com` setzt. (`GC_WG_HOST` kann auch eine blanke öffentliche IP sein, aber derselbe Hostname vereinfacht Peer-Konfigurationen.)

Jede Domain, für die du später eine Reverse-Proxy-Route einrichtest, braucht einen eigenen A-Record, der auf denselben Host zeigt.

### Ports

| Port | Protokoll | Zweck | Erreichbar von |
|---|---|---|---|
| 80 | TCP | HTTP → HTTPS Redirect, **ACME HTTP-01-Challenge** | Internet |
| 443 | TCP | HTTPS für Admin-UI und alle Reverse-Proxy-Routen | Internet |
| 443 | UDP | HTTP/3 (optional, empfohlen) | Internet |
| 51820 | UDP | WireGuard-VPN-Endpunkt | Internet |
| 53 | TCP/UDP auf `127.0.0.1` und auf der VPN-Gateway-IP (`10.8.0.1` per Default) | Interner DNS für VPN-Peers | nur Container (Loopback + WG-Interface) |

Sofern auf dem Host bereits etwas auf `127.0.0.1:53` lauscht (häufige Ursachen: NetworkManager-dnsmasq, libvirt-dnsmasq, bind9), weigert sich der GateControl-Container zu starten. `systemd-resolved` nutzt `127.0.0.53` und kollidiert **nicht**. Das Entrypoint-Skript prüft das explizit und beendet sich mit einer klaren Fehlermeldung, falls es einen anderen Listener findet.

Öffne die ersten vier Ports in deiner Cloud-Firewall / iptables / ufw, bevor du den Container startest.

---

## 2. Verzeichnislayout

Lege ein dediziertes Deploy-Verzeichnis an — **getrennt von einem eventuell geklonten Source-Repository**. Der empfohlene Pfad ist `/opt/gatecontrol/`:

```
/opt/gatecontrol/
├── docker-compose.yml    # Image, Ports, Volume
├── .env                  # deine Config (Passwörter, Domain etc.)
├── update.sh             # Helper-Skript zum Pullen + Neustart
└── data/                 # entsteht beim ersten Start — hält DB, Certs, Keys, WG-Config
```

> **Achtung:** Die ausgelieferte `docker-compose.yml` bindet `./data:/data`. Installationen mit einer älteren Compose-Datei halten `/data` im **benannten Docker-Volume** `gatecontrol-data` – so eine Installation nicht einfach auf die neue Datei umstellen (sie startet sonst mit leerer Datenbank), sondern nach [§12](#12-migration-bestehender-installationen) umziehen. Bis dahin erkennt `update.sh` das Volume selbst.

Warum getrennt vom Source-Repo:

- Klares mentales Modell: "Code" und "Config" werden nie vermischt.
- Das Source-Repo kann jederzeit frisch geklont, aufgeräumt oder aktualisiert werden, ohne Produktiv-Zustand zu verlieren.
- Ein-Zeilen-Backup: `tar czf backup.tar.gz /opt/gatecontrol` sichert alles.

```bash
mkdir -p /opt/gatecontrol
cd /opt/gatecontrol
```

---

## 3. Setup-Dateien herunterladen

Drei Varianten. Alle enden mit denselben Dateien in `/opt/gatecontrol/`.

### Variante A — Interaktives Setup (empfohlen)

`setup.sh` herunterladen und ausführen. Es installiert Docker, falls es fehlt, führt interaktiv durch die `.env`-Werte, erzeugt sichere Secrets und startet den Container:

```bash
cd /opt/gatecontrol
curl -fsSLO https://github.com/CallMeTechie/gatecontrol/releases/latest/download/setup.sh
curl -fsSLO https://github.com/CallMeTechie/gatecontrol/releases/latest/download/docker-compose.yml
curl -fsSLO https://github.com/CallMeTechie/gatecontrol/releases/latest/download/.env.example
bash setup.sh
```

`setup.sh` fragt auch die Zeitzone ab (`TZ` in der `.env`), legt den Ordner `data/` an, holt `update.sh` aus dem Image und richtet auf Nachfrage den 5-Minuten-Zeitplan für Updates ein (siehe [§11](#11-updates)).

Dann direkt zu [§6 Erster Login](#6-erster-login) — setup.sh erledigt den Rest.

### Variante B — Manuell (volle Kontrolle)

```bash
cd /opt/gatecontrol
curl -fsSLO https://github.com/CallMeTechie/gatecontrol/releases/latest/download/docker-compose.yml
curl -fsSLO https://github.com/CallMeTechie/gatecontrol/releases/latest/download/.env.example
curl -fsSLO https://dl.activ8.dev/callmetechie/gatecontrol/latest/update.sh
chmod +x update.sh
cp .env.example .env
```

Weiter mit [§4 `.env` konfigurieren](#4-env-konfigurieren).

### Variante C — Offline / Air-gapped

Für Hosts ohne Internetzugriff während des Installs das Image-Tarball aus einem Release laden:

```bash
curl -fsSLO https://github.com/CallMeTechie/gatecontrol/releases/latest/download/gatecontrol-image.tar.gz
docker load < gatecontrol-image.tar.gz
rm gatecontrol-image.tar.gz
```

Weiter mit `docker-compose.yml` und `.env.example` aus Variante B.

### Image-Quelle (Lizenz-Registry)

Die Release-Images kommen aus der Lizenz-Registry von ACTIV.8, `registry.activ8.dev/callmetechie/gatecontrol` (Tags `latest` und die Version, z. B. `1.335.0`). Sie liefert dieselben Images wie `ghcr.io/callmetechie/gatecontrol`, aber nur nach einer Anmeldung mit einem GateControl-Lizenzschlüssel als Passwort (der Benutzername ist beliebig; wir nehmen `lizenz`):

```bash
read -r -s -p "Lizenzschlüssel: " K && printf '%s\n' "$K" | docker login registry.activ8.dev -u lizenz --password-stdin; unset K
```

- `setup.sh` fragt nach dem Schlüssel (optional, ohne Anzeige, wird nicht gespeichert) und meldet sich an. Ohne Schlüssel — oder wenn die Anmeldung scheitert — lädt es das Image wie bisher von `ghcr.io` und trägt diese Quelle in die `docker-compose.yml` ein.
- `update.sh` meldet sich vor jedem Pull aus der Registry an, mit dem Schlüssel dieser Installation: dem, den der laufende Container nutzt (`GC_LICENSE_KEY`, sonst der unter Einstellungen → Lizenz aktivierte), sonst `GC_LICENSE_KEY` aus der `.env`. Der Schlüssel geht nur über stdin an Docker — nie auf eine Kommandozeile oder ins Log. Docker merkt sich die Anmeldung in `/root/.docker/config.json` (wie bei jedem `docker login`).
- Eine Installation, deren `docker-compose.yml` noch `ghcr.io/callmetechie/gatecontrol` nennt, stellt `update.sh` um, sobald es einen Lizenzschlüssel findet und Anmeldung und Pull klappen: erst dann wird die Image-Zeile umgeschrieben (alte Datei: `docker-compose.yml.ghcr.bak`). Ohne Lizenzschlüssel ändert sich nichts. Ein gescheiterter Versuch landet im Log und wird nach einer Stunde wiederholt; das Update selbst läuft dann wie bisher von `ghcr.io`.
- Nennt die `docker-compose.yml` die Registry und scheitert Anmeldung oder Pull, endet der Lauf als **fehlgeschlagen** (Dashboard: „Update fehlgeschlagen“); die laufende Version bleibt unverändert.
- Variante B ohne Lizenzschlüssel: die Image-Zeile durch `ghcr.io/callmetechie/gatecontrol:latest` ersetzen. Variante C: das geladene Image passend taggen, z. B. `docker tag gatecontrol:latest ghcr.io/callmetechie/gatecontrol:latest`, und dieselbe Zeile eintragen.

---

## 4. `.env` konfigurieren

Bearbeite `/opt/gatecontrol/.env`. Drei Werte sind **Pflicht**; alle anderen haben sinnvolle Defaults.

### Pflicht

| Variable | Bedeutung | Beispiel |
|---|---|---|
| `GC_ADMIN_PASSWORD` | Anfangspasswort für den `admin`-Account. Wird **nur** beim ersten Start gelesen — spätere Änderungen laufen über das UI. | `R7!xK2#wPq9$Lm4v` |
| `GC_WG_HOST` | Öffentliche IP oder Hostname, den VPN-Clients anrufen. Muss aus dem Internet auf UDP/51820 erreichbar sein. | `gate.example.com` oder `198.51.100.42` |
| `GC_BASE_URL` | Volle URL der Admin-UI. Caddy verwendet den Hostnamen für Let's-Encrypt-Zertifikat. | `https://gate.example.com` |

### Dringend empfohlen

| Variable | Warum | Beispiel |
|---|---|---|
| `GC_CADDY_EMAIL` | Let's Encrypt kontaktiert dich bei Ablauf-Warnungen oder Problemen. Ohne funktioniert, aber du hast keinen Recovery-Kanal. | `admin@example.com` |
| `TZ` | Zeitzone des Servers. Die Gateways übernehmen sie (Portscan, Speedtest-Plan, Zeiten des DNS-Filters); ohne `TZ` rechnen Server und Gateways in UTC. Steht nicht in der `.env.example` – selbst ergänzen. Nach Änderungen `docker compose up -d`, nicht `docker restart`. | `Europe/Berlin` |

### Optional — leer lassen für Auto-Generierung

| Variable | Verhalten bei leer |
|---|---|
| `GC_SECRET` | Ein 48-Byte-Session-Secret wird beim ersten Start generiert und in `/data/.session_secret` (chmod 600) abgelegt. |
| `GC_ENCRYPTION_KEY` | Ein 32-Byte-AES-256-Key wird generiert und in `/data/.encryption_key` (chmod 600) abgelegt. **Unbedingt sichern.** Ein Restore der DB ohne passenden Key schlägt fehl. |

Die komplette Referenz mit WireGuard-Tuning, Rate-Limits, Timeouts, Client-Update-Repos und Lizenzkey steht in der `.env.example` im Repository.

Die Adressen des Lizenzservers (`GC_LICENSE_SERVER`, `GC_LICENSE_SERVER_V2`, `GC_LICENSE_JWKS_URL`, `GC_LICENSE_EOL_URL`) sind optional und nehmen eine **kommagetrennte Liste mit Fallback**: Die nächste Adresse wird nur bei Netzfehler, Zeitüberschreitung oder 5xx gefragt, nie nach einer Antwort wie 403, 422 oder 429. Leer gelassen gilt nur der Lizenzserver ACTIV.8 (bei `GC_LICENSE_EOL_URL` zusätzlich das Release-Asset auf GitHub, siehe `.env.example`). Steht in einer Liste noch die frühere Standardadresse der Website, ersetzt der Server sie beim Start durch die ACTIV.8-Adresse (oder lässt sie weg, wenn die schon in der Liste steht); eigene Adressen und ihre Reihenfolge bleiben, das Protokoll nennt die betroffenen Variablen. Der Aussteller der Tokens bleibt `callmetechie.de` – das ist keine Adresse.

### Datei editieren

```bash
cd /opt/gatecontrol
nano .env   # oder vim oder ein anderer Editor
```

Die drei Pflichtwerte setzen. Speichern und Editor verlassen.

---

## 5. Erster Start

```bash
cd /opt/gatecontrol
docker compose up -d
docker compose logs -f
```

Beim ersten Lauf macht das Entrypoint eine Reihe von Dingen. Zu erwarten ist in etwa diese Reihenfolge:

1. `» Auto-detected egress interface: <name>` — das Netzwerk-Interface für VPN-NAT. Bei Fallback auf `eth0` ist das auf den meisten Cloud-VMs korrekt; Hosts mit ungewöhnlichen NIC-Namen werden automatisch erkannt.
2. `» MASQUERADE rule active: 10.8.0.0/24 → <iface>` — iptables-NAT-Regel ist aktiv.
3. `» Generating WireGuard server keypair...` — nur beim Erststart. Der Private-Key landet in `./data/wireguard/wg0.conf` mit `chmod 600`.
4. `» Session secret generated and saved` — nur beim Erststart.
5. `» Encryption key generated and saved` — nur beim Erststart.
6. `» Generating dnsmasq config (split-horizon for <hostname> → 10.8.0.1)...` — interner DNS.
7. `» Exporting Caddy JSON from DB...` — auf frischer DB sind noch keine User-Routen vorhanden, aber die **Management-UI-Route** (`GC_BASE_URL`-Hostname → `127.0.0.1:3000`) wird automatisch injiziert. Du musst diese Route nicht manuell anlegen.
8. `» Starting services via supervisord...`
9. Caddy bootet, holt sich das Let's-Encrypt-Zertifikat für den `GC_BASE_URL`-Hostnamen. Der erste Cert-Fetch dauert 10–30 Sekunden. Achte auf:
   - `obtaining certificate` gefolgt von
   - `certificate obtained successfully`
   - Bei `lookup <hostname>: no such host` oder `unable to fetch certificate` ist der DNS noch nicht propagiert — der ACME-Client retry automatisch.
10. WireGuard startet, Interface `wg0` kommt hoch.
11. Node.js-Webapp startet auf `127.0.0.1:3000`. Caddy proxied Requests auf dem `GC_BASE_URL`-Hostnamen dorthin.

Log-Tail mit `Ctrl+C` verlassen — der Container läuft im Hintergrund weiter.

---

## 6. Erster Login

Im Browser `GC_BASE_URL` öffnen, z.B. `https://gate.example.com`.

- **Username:** `admin` (konfigurierbar via `GC_ADMIN_USER`)
- **Passwort:** Der Wert aus `GC_ADMIN_PASSWORD`

### Die Management-UI-Route ist automatisch

Du musst **keine** Reverse-Proxy-Route für die Admin-UI selbst anlegen. GateControl liest `GC_BASE_URL` aus und injiziert eine Caddy-Route, die den Hostnamen auf den internen Node.js-Port mappt. Damit ist das Henne-Ei-Problem "Ich brauche die UI, um die UI zu konfigurieren" beim ersten Start gelöst.

### Empfohlene erste Aktionen

1. **Admin-Passwort ändern** — Benutzermenü oben rechts → Profil → Passwort ändern. Ab hier ist `GC_ADMIN_PASSWORD` in der `.env` irrelevant; der Hash liegt in der DB.
2. **SMTP konfigurieren** (optional, aber nützlich) — Einstellungen → E-Mail-Versand. Erforderlich für Route-Authentifizierung mit E-Mail-OTP, für E-Mail-Alerts und die Test-E-Mail-Funktion.
3. **E-Mail-Alerts konfigurieren** (optional) — Einstellungen → Benachrichtigungen. Auswählen, welche Event-Gruppen Benachrichtigungen auslösen sollen.
4. **Security-Einstellungen prüfen** — Einstellungen → Anmeldung & Konten (Kontosperrung). Die Defaults (Passwort-Komplexität, Account-Lockout nach Fehlversuchen) sind sinnvoll; anpassen an die eigene Policy.

---

## 7. Erster Peer und erste Route

### VPN-Peer anlegen

1. **Peers** → **Neuer Peer**
2. Namen vergeben (z.B. `laptop-alice`).
3. GateControl generiert automatisch ein Keypair und weist eine IP aus `GC_WG_SUBNET` zu (Default `10.8.0.0/24`, erster Peer erhält `10.8.0.2`).
4. **Konfiguration herunterladen** für eine `.conf`-Datei oder den angezeigten QR-Code mit der WireGuard-Mobile-App scannen.
5. Der Peer zeigt sich als online, sobald der Client den ersten Handshake abgeschlossen hat (Status-Punkt in der Peer-Liste beobachten).

### Reverse-Proxy-Route anlegen

Typischer Fall: einen internen Dienst hinter dem VPN über HTTPS und eine öffentliche Domain bereitstellen.

1. DNS-A-Record für `service.example.com` anlegen, der auf die öffentliche IP des GateControl-Hosts zeigt.
2. **Routen** → **Neue Route**
3. **Domain:** `service.example.com`
4. **Ziel:** Peer aus dem Dropdown wählen (z.B. `laptop-alice`); die IP wird automatisch eingetragen. Oder manuell eine IP setzen.
5. **Ziel-Port:** Der Port, auf dem der Dienst im Peer-Netzwerk lauscht (z.B. `80`, `8080`, `5001`).
6. **Backend HTTPS** aktivieren, falls das Ziel ein Self-Signed-TLS nutzt (z.B. Synology DSM auf Port 5001).
7. Speichern.

Innerhalb weniger Sekunden holt Caddy das Zertifikat und beginnt die Route auszuliefern.

---

## 8. Installation verifizieren

### Container-Health

```bash
cd /opt/gatecontrol
docker compose ps
```

Erwartet:

```
NAME          IMAGE                                       STATUS                   PORTS
gatecontrol   registry.activ8.dev/callmetechie/gatecontrol:latest     Up 2 minutes (healthy)
```

Das `(healthy)`-Tag bedeutet, Dockers interner Healthcheck gegen `/health` ist positiv.

### `/health`-Endpunkt

Vom Host aus:

```bash
curl -s http://127.0.0.1:3000/health | jq
```

Erwartet:

```json
{
  "ok": true,
  "version": "1.52.0",
  "uptime": 42,
  "db": true,
  "wireguard": true,
  "caddy": true
}
```

Aus dem Internet (anonym):

```bash
curl -s https://gate.example.com/health
```

Erwartet — anonymen Aufrufern werden keine internen Details geleakt:

```json
{"ok":true}
```

Eingeloggte Admins sehen die vollen Details auch im Browser: öffne `GC_BASE_URL/health` in derselben Registerkarte, in der du eingeloggt bist.

### Container-Logs

```bash
docker compose logs --tail 100
```

Die mitgelieferte `docker-compose.yml` rotiert die Container-Logs von `gatecontrol` und `guacd` (`json-file`, 3 × 10 MB). Docker rotiert von sich aus nie; auf Hosts, die vor 1.126 installiert wurden, denselben `logging:`-Block bei beiden Diensten in der eigenen `docker-compose.yml` ergänzen und einmal `docker compose up -d` ausführen.

Nach dem Boot-Strap sollten keine `level=error`-Zeilen mehr auftauchen. Häufige Nicht-Fehler, die du **ignorieren** kannst:

- `dnsmasq warning: interface wg0 does not currently exist` beim Start — dnsmasq kommt vor wg-quick hoch; `bind-dynamic` fängt das ab.
- `storage cleaning happened too recently; skipping for now` — Caddy-Self-Log bei jedem Start.

---

## 9. Troubleshooting

### Container startet nicht: `GC_ADMIN_PASSWORD is not set or still default`

`GC_ADMIN_PASSWORD` in `.env` auf ein echtes Passwort setzen und `docker compose up -d` erneut ausführen. Das Entrypoint verweigert den Start bei Placeholder `changeme` mit Absicht.

### Container startet nicht: `GC_WG_HOST is not set or still the example value`

Analog — `GC_WG_HOST` in `.env` setzen. Jeder Wert außer `gate.example.com` läuft durch.

### Container beendet sich mit `127.0.0.1:53 is already bound`

Ein anderer Prozess auf dem Host belegt den DNS-Port, den der Container für seinen internen dnsmasq braucht. Konflikt identifizieren und beseitigen:

```bash
ss -lntup | grep ':53 '
```

Häufige Verursacher:

- **NetworkManager-dnsmasq** — `systemctl disable --now NetworkManager` (auf Headless-Servern).
- **libvirt-dnsmasq** — `systemctl disable --now libvirtd` oder libvirts Default-Netzwerk umkonfigurieren.
- **bind9 / named** — stoppen oder GateControl auf einen anderen Host verschieben.

`systemd-resolved` (bindet `127.0.0.53`) kollidiert **nicht**.

### Let's Encrypt scheitert: `unable to fetch certificate`

Häufigste Ursachen in dieser Reihenfolge:

1. **DNS noch nicht propagiert.** Let's Encrypt muss den Hostnamen aus dem Internet zu diesem Host auflösen. `dig +short gate.example.com` muss die öffentliche IP zurückliefern. Bis zu 30 Minuten nach Setzen des Records warten.
2. **Port 80 nicht aus dem Internet erreichbar.** ACME-HTTP-01-Challenges kommen auf Port 80. In der Cloud-Firewall freigeben.
3. **Let's-Encrypt-Rate-Limits erreicht.** Bei vielen Neustarts in kurzer Zeit kann das Limit ca. 1 Stunde greifen. Caddy-Log auf `rateLimited`-Antworten prüfen.

Caddy wiederholt automatisch mit exponentiellem Backoff — der Container muss nicht neu gestartet werden.

### Admin-UI liefert SSL/TLS-Fehler im Browser (`ERR_SSL_PROTOCOL_ERROR`)

Drei Dinge in dieser Reihenfolge prüfen:

1. **Container noch beim Booten?** Der erste Cert-Fetch braucht 10–30 Sekunden. Warten und neu laden.
2. **DNS zeigt auf den richtigen Host?** `curl -v https://gate.example.com 2>&1 | grep -i "connected"` — die IP in den Klammern muss die öffentliche IP dieses Hosts sein.
3. **Jemand hat die Test-Suite gegen das Live-Admin-API laufen lassen?** GateControl nutzt `network_mode: host` für dynamisches L4-Port-Binding. Das Ausführen von `npm test` auf dem Host, während der Container läuft, hat früher die Live-Caddy-Config überschrieben. Seit v1.50.9 gefixt — ältere Versionen updaten, dann ist das Problem dauerhaft weg.

### `/health` liefert 503

JSON-Antwort aus einem Localhost-Call lesen (`curl -s http://127.0.0.1:3000/health`). Welches der Felder `db`, `wireguard`, `caddy` `false` ist, sagt dir, was kaputt ist:

- `db: false` — SQLite-Datei-Permissions falsch oder Platte voll. `ls -la /opt/gatecontrol/data/gatecontrol.db` muss Owner `101:_ssh` zeigen (das ist der Container-User `gatecontrol` aus Host-Sicht).
- `wireguard: false` — `/sys/class/net/wg0` fehlt. `docker compose logs` nach wg-quick-Fehlern durchsuchen.
- `caddy: false` — Caddy antwortet nicht auf seinem Socket im Container, oder eine Anfrage darüber kommt nicht bis zur App. `docker compose logs` nach Caddy-Crashes durchsuchen.

### VPN-Peers verbinden sich, haben aber kein Internet

Die `GC_NET_INTERFACE`-Autodetection wählt das Default-Route-Interface. Bei Hosts mit ungewöhnlichen Namen (z.B. Container-in-Container) kann das fehlschlagen und auf `eth0` zurückfallen. `GC_NET_INTERFACE` explizit in `.env` setzen und neustarten:

```bash
ip route | awk '/^default/ {print $5; exit}'   # echten Interface-Namen ermitteln
```

---

## 10. Backup und Restore

### Was zu sichern ist

Alles unter `/opt/gatecontrol/` — insbesondere:

- `.env` — deine Config (Passwörter, Domain).
- `data/gatecontrol.db` — die Datenbank (Peers, Routen, User, Sessions, Logs).
- `data/.encryption_key` — der AES-256-Key für verschlüsselte DB-Spalten. **Ohne diesen Key ist die DB wertlos.**
- `data/.session_secret` — Cookie-Signing-Key. Ein Verlust entwertet nur bestehende Sessions; nicht kritisch.
- `data/wireguard/wg0.conf` — WireGuard-Server-Private-Key. Wird bei Neuinstall neu erzeugt, bestehende Peers bräuchten dann neue Configs.
- `data/caddy/` — Zertifikate und Private-Keys. Let's Encrypt kann sie neu ausstellen, aber Rate-Limits bei häufigen Restores beachten.

### Voll-Backup (empfohlen)

```bash
BACKUP=/backup/gatecontrol-$(date +%F).tar.gz
tar czf "$BACKUP" -C /opt gatecontrol
chmod 600 "$BACKUP"   # enthält Secrets — entsprechend schützen
```

Das Archiv ist self-contained und kann die komplette Installation wiederherstellen. Verschlüsselt oder auf einem Access-kontrollierten Volume speichern.

Es enthält auch die Protokolle (`data/caddy/access.log`, `data/logs/`) mit Adressen und Zugriffen deiner Dienste, in älteren Zeilen auch mit Suchworten aus GateControl. Die Sicherungen, die GateControl selbst anlegt, enthalten keine Protokolldateien.

### In-UI-Backup

Einstellungen → Backups → **Konfiguration herunterladen**. Liefert eine portable JSON-Datei mit Peers, Routen, Route-Auth-Configs, ACL-Regeln, Settings, Webhooks und verschlüsselten Keys. Die Sicherung enthält alle Konten, darum fragt GateControl vor jedem Herunterladen „Bist du es?“ (Passkey bzw. 2FA-Code, ohne beides das Passwort). Wiederherstellen unter Einstellungen → **Gefahrenzone** — funktioniert über Instanzen hinweg, solange der Encryption-Key identisch ist (oder dieselbe Instanz ist).

Das In-UI-Backup enthält **keine** Caddy-Zertifikate — die werden nach Restore automatisch neu ausgestellt.

### Backups außer Haus (Pro, „geplante Backups")

Nach jedem automatischen Backup kann GateControl eine verschlüsselte Kopie per SFTP (Schlüssel-Anmeldung mit einem von GateControl erzeugten Schlüssel — dessen öffentlichen Schlüssel auf dem Ziel in `~/.ssh/authorized_keys` eintragen), SMB, S3-kompatiblen Speicher oder WebDAV hochladen (Einstellungen → Backups). Die Dateien heißen `gatecontrol-JJJJMMTT-HHmmss.gcbk`; pro Ziel bleiben nur die neuesten *n* davon, andere Dateien werden nie angefasst. Sie sind mit deiner Passphrase verschlüsselt (scrypt + AES-256-GCM) und enthalten — solange du es nicht abschaltest — den Encryption-Key; **Passphrase + Datei genügen also für eine Wiederherstellung auf neuer Hardware**: die `.gcbk` unter Einstellungen → Gefahrenzone (Wiederherstellen) hochladen und die Passphrase eingeben. Ohne GateControl: `node src/bin/offsite-decrypt.js <datei.gcbk> -o backup.json [-k encryption_key]` (im Container: `docker exec -it gatecontrol node /app/src/bin/offsite-decrypt.js …`). Die Passphrase außerhalb des Servers aufbewahren — sie lässt sich nicht wiederherstellen. Ein NAS im LAN hinter einem Gateway erreichst du wie ein Speicherziel über die Wahl **„Verbindung“** (WebDAV, SMB, SFTP): „Über ein VPN-Gerät“ (das Gateway oder die NAS als Peer, dazu der Port) oder „Über eine Weiterleitung“ (eine L4-Route, darf „nur intern“ bleiben; WebDAV mit http auch eine HTTP-Route über ein Gateway). Bei WebDAV bestimmt die Adresse weiter Pfad, Host-Name und den Namen für die Zertifikatsprüfung — ein privates DSM-Zertifikat unter „Eigenes Zertifikat oder eigene CA (PEM)“ hinterlegen. „Speicherziel von Drive/Plugins übernehmen“ trägt Adresse, Benutzer, Verbindung und Zertifikat eines Speicherziels ein und kopiert beim Speichern dessen Passwort (einmal, nicht verknüpft). Zeigt der Name der NAS auf diesen Server selbst und die Verbindung scheitert, sagt der Test das. Die alte Variante — als Host die VPN-Adresse des Servers (Standard `10.8.0.1`) und den Listen-Port einer internen L4-Route — geht weiter.

---

## 11. Updates

### Automatisches Update

`update.sh` ist ein Host-Helfer (**nicht** Teil des Container-Images) und hält den Server auf dem neuesten GHCR-Image. Aus dem Deploy-Verzeichnis ausführen:

```bash
cd /opt/gatecontrol
./update.sh
```

Ablauf:

1. Pullt `:latest` des Images aus der `docker-compose.yml` — `registry.activ8.dev/callmetechie/gatecontrol` nach `docker login` mit dem Lizenzschlüssel, oder `ghcr.io/callmetechie/gatecontrol` bei Installationen ohne Lizenzschlüssel (siehe [Image-Quelle](#image-quelle-lizenz-registry)). Anmelde- oder Pull-Fehler = Abbruch; der laufende Container bleibt unverändert.
2. Vergleicht den **Image-Digest des laufenden Containers** mit dem von `:latest` — *nicht* den `docker pull`-Output. (`docker pull` meldet „Image is up to date", sobald `:latest` lokal schon vorliegt, der Container aber noch ein älteres Image fährt — das würde das Update sonst stillschweigend überspringen.)
3. Gleich → loggt `Already up to date`, Exit 0 (kein Neustart).
4. Ungleich (oder kein laufender Container) → `docker compose up -d --force-recreate --wait`, blockiert bis der Healthcheck grün ist. Ein kaputtes Image ist damit ein **fehlgeschlagener Deploy** (Exit 1), keine still ungesunde Instanz.
5. Loggt nach `/var/log/gatecontrol-update.log` und stdout.

**Aus dem Deploy-Verzeichnis ausführen** (`/opt/gatecontrol`). Das Skript verweigert (Exit 3) den Recreate aus einem anderen Verzeichnis als dem, aus dem der Container deployt wurde: ein Lauf aus dem Source-Checkout würde dessen `docker-compose.yml` nutzen, ein anderes `/data`-Volume mounten und die Live-Datenbank überschreiben.

#### Einplanen

Host-Cron-Job (als root, auf das **Deploy**-Verzeichnis zeigend):

```
# /etc/cron.d/gatecontrol-update
*/5 * * * * root /opt/gatecontrol/update.sh
```

`*/5` (alle 5 Minuten) ist für dieses Feature **Pflicht**, in beiden Modi — der Update-Status im Dashboard, die Aktualitätsprüfung und der „Update jetzt"-Trigger setzen alle voraus, dass das Skript mindestens alle 5 Minuten läuft. Ein Tagesintervall (z.B. `0 3 * * *`) ist hier **ungeeignet**: Eine manuelle „Update jetzt"-Anforderung bliebe bis zu 24 Stunden unbearbeitet liegen, und das Dashboard zeigte dauerhaft einen falschen „veraltet"-Status. Ein systemd-Timer mit derselben 5-Minuten-Taktung funktioniert genauso.

#### Modus (Automatisch / Manuell)

Der Update-**Modus** wird in der Server-Karte **Einstellungen → Updates** gewählt. Derselbe `*/5`-Cron läuft in beiden Modi — nur was er pro Lauf *tut*, unterscheidet sich:

- **Automatisch** — jeder Cron-Lauf vergleicht die Digests und **deployt**, sobald `:latest` vom laufenden Container abweicht. Der Server zieht jeden Release binnen Minuten nach, vollständig unbeaufsichtigt.
- **Manuell** — jeder Cron-Lauf **pollt** nur das `pending-update`-Flag, das der Button **„Update jetzt"** im Dashboard schreibt. Kein Flag → er tut nichts (kein Recreate, kein Änderungsrauschen). Beim Klick auf „Update jetzt" wird das Flag gesetzt und der nächste Cron-Lauf (binnen 5 Minuten) führt den Deploy aus. Genau deshalb ist `*/5` auch im Manuell-Modus Pflicht: Ein langsameres Intervall verzögert deinen manuellen Trigger um die volle Cron-Periode.

**Automatisches Rollback:** Vor jedem Recreate taggt `update.sh` das laufende Image als `<image>:rollback` (z. B. `registry.activ8.dev/callmetechie/gatecontrol:rollback`). Wird das neue Image nicht innerhalb von `GC_WAIT_TIMEOUT` gesund, zeigt `:latest` lokal wieder auf dieses Image und der Container wird ohne Pull daraus neu erstellt (`docker-compose.yml` bleibt unverändert). Das Dashboard zeigt dann „Update … fehlgeschlagen — Vorversion wiederhergestellt", das Skript endet mit Exit 1. Die ID des fehlerhaften Images landet in `data/.auto-update-bad-image`; im Automatik-Modus wird dieses Image übersprungen, bis ein neueres `:latest` erscheint — ein kaputtes Release wird also nicht alle 5 Minuten erneut ausgerollt. Im Manuell-Modus versucht „Update jetzt" es bewusst noch einmal. Scheitert auch das Rollback, endet das Skript mit Exit 4, das Dashboard zeigt „Update und Rollback fehlgeschlagen" und du musst eingreifen (`docker compose ps`, `docker compose logs gatecontrol`). Der `:rollback`-Tag hält genau ein Vorgänger-Image auf der Platte; das Prune (nur ungetaggte Images) entfernt es nie.

**Wartungsfenster (Automatik-Modus):** Unter Einstellungen → Updates lassen sich automatische Deploys auf ein Zeitfenster beschränken, z. B. 03:00–05:00 in `Europe/Berlin` (auch über Mitternacht, z. B. 23:00–02:00). Der Server schreibt es in `data/.auto-update-config.json`; außerhalb des Fensters zieht `update.sh` das neue Image zwar schon, protokolliert aber `outside maintenance window` und meldet den Status `waiting_window` — ausgerollt wird beim ersten Cron-Lauf im Fenster. „Update jetzt" rollt sofort aus, unabhängig vom Fenster. Die Zeitzone kommt aus den tzdata des Hosts (`/usr/share/zoneinfo`); fehlen sie, rechnet `date` in UTC und das Skript warnt im Log. Das Fenster braucht die `update.sh` ab GateControl 1.126 — ein älteres Skript ignoriert es und rollt weiter jederzeit aus.

**Datenbank-Sicherung vor Migrationen:** Muss eine neue Version die Datenbank migrieren, kopiert GateControl sie vorher nach `data/backups/pre-migration/gatecontrol-v<von>-v<bis>-<Zeitstempel>.db` (nur für den Besitzer lesbar, die letzten 3 bleiben; Download unter Einstellungen → Backups). Scheitert die Kopie (Platte voll, Rechte), startet der Container nicht und `update.sh` rollt auf das vorherige Image zurück. Notausgang: `GC_SKIP_PRE_MIGRATION_BACKUP=1` in der `.env`.

Stellschrauben (Umgebungsvariablen): `GC_IMAGE`, `GC_CONTAINER`, `GC_WAIT_TIMEOUT` (Default 150 s), `GC_UPDATE_LOG`, `COMPOSE_DIR`.

#### Upgrade von einer älteren `update.sh`

Falls du `update.sh` bereits aus einer früheren GateControl-Version per Cron betreibst, musst du sie **einmalig** durch die aktuelle (modusbewusste) Version aus diesem Release ersetzen. Das ältere Skript kennt weder den Automatisch/Manuell-Modus noch das `pending-update`-Flag. Solange du es nicht austauschst, zeigt das Dashboard eine **`mode_mismatch`**-Warnung und der **Manuell-Modus wird nicht wirksam** — das veraltete Skript deployt (bzw. überspringt) weiter, unabhängig vom in den Einstellungen gewählten Modus. Kopiere die neue `update.sh` ins Deploy-Verzeichnis, dann verschwindet die Warnung beim nächsten Cron-Lauf. Dasselbe gilt für das Wartungsfenster (1.126): `update.sh` einmal ersetzen, sonst wirkt das Fenster nicht.

### Manuelles Update

```bash
cd /opt/gatecontrol
docker compose pull      # registry.activ8.dev: einmal docker login wie in §3 „Image-Quelle“
docker compose up -d
```

Downtime liegt bei etwa 10–30 Sekunden während Container-Restart und Caddy-Reload des persistierten Zustands. Datenmigration ist nie nötig — Migrationen laufen automatisch beim Container-Start mit Per-Step-Commits, sodass ein gescheiterter Schritt keine erfolgreichen Schritte zurückrollt.

### Nach dem Update verifizieren

```bash
curl -s http://127.0.0.1:3000/health | jq .version
```

Der Versions-String muss zum gepullten Tag passen.

---

## 12. Migration bestehender Installationen

Falls du eine ältere GateControl-Installation mit einem **Named Docker Volume** hast (der historische Default), kannst du mit ca. 15 Sekunden Downtime auf das empfohlene Layout in `/opt/gatecontrol/` umziehen. Named Volumes sind vom Host-Dateisystem aus unsichtbar und machen Backups umständlich; Bind-Mounts lösen das.

Liegt die Installation schon im richtigen Ordner und nur `/data` steckt noch im Volume, ist der Umzug an Ort und Stelle einfacher: [Handbuch, FAQ „Server-Daten von einem Docker-Volume nach ./data umziehen“](docs/handbuch/07-faq.md#server-daten-von-einem-docker-volume-nach-data-umziehen). Bis zum Umzug erkennt `update.sh` das Volume selbst und arbeitet damit (Hinweis `NOTE: /data of 'gatecontrol' is the Docker volume …` im Update-Protokoll).

Schritte:

```bash
# 1. Quelle verifizieren
docker inspect gatecontrol --format '{{range .Mounts}}{{.Type}} {{.Source}}{{"\n"}}{{end}}'
# Zeigt "volume <pfad>" → weiter. Zeigt "bind <pfad>" → schon fertig.

# 2. Neue Location vorbereiten
mkdir -p /opt/gatecontrol
cp /pfad/zum/alten/.env /opt/gatecontrol/.env
cat > /opt/gatecontrol/docker-compose.yml <<'EOF'
services:
  gatecontrol:
    image: registry.activ8.dev/callmetechie/gatecontrol:latest   # ohne Lizenzschlüssel: ghcr.io/callmetechie/gatecontrol:latest
    container_name: gatecontrol
    network_mode: host
    cap_add:
      - NET_ADMIN
    volumes:
      - ./data:/data
    env_file:
      - .env
    restart: unless-stopped
    logging:
      driver: json-file
      options:
        max-size: "10m"
        max-file: "3"
EOF

# 3. Alt stoppen, Daten kopieren, Neu starten (kurze Downtime)
cd /pfad/zum/alten  # wo das alte docker-compose.yml liegt
docker compose down

mkdir -p /opt/gatecontrol/data
VOL_PATH=$(docker volume inspect <alter-volume-name> --format '{{.Mountpoint}}')
cp -a "$VOL_PATH"/. /opt/gatecontrol/data/
chown -R 101:102 /opt/gatecontrol/data

cd /opt/gatecontrol
docker compose up -d

# 4. Verifizieren
docker inspect gatecontrol --format '{{range .Mounts}}{{.Type}} {{.Source}}{{"\n"}}{{end}}'
# sollte jetzt zeigen: bind /opt/gatecontrol/data
curl -s http://127.0.0.1:3000/health | jq
```

Das alte Named Volume mindestens 24 Stunden als Fallback liegen lassen. Wenn du sicher bist, dass das neue Setup läuft:

```bash
docker volume rm <alter-volume-name>
```

---

## Hilfe bekommen

- **Bug-Reports / Feature-Requests:** [GitHub Issues](https://github.com/CallMeTechie/gatecontrol/issues)
- **Security-Meldungen:** siehe [SECURITY.md](SECURITY.md)
- **Diskussionen:** [GitHub Discussions](https://github.com/CallMeTechie/gatecontrol/discussions)

Beim Öffnen eines Issues die Ausgabe von Folgendem beilegen:

```bash
docker compose ps
docker compose logs --tail 200
curl -s http://127.0.0.1:3000/health
```

und sensible Werte (Passwörter, Tokens, Private-Keys) vor dem Posten schwärzen.
