# 11. Fernwartung per SSH

[← Haus-Failover](10-haus-failover.md) · [Inhaltsverzeichnis](README.md)

Mit der **Fernwartung per SSH** öffnest du direkt im Portal ein Terminal auf
deinem Gateway – zum Beispiel, um nachzusehen, warum ein Dienst nicht läuft.
Dafür gibt es einen eigenen **GateControl-SSH-Schlüssel**. Du musst keinen
Schlüssel auf die SD-Karte kopieren und keinen Port in deinem Router öffnen.

> **Stand dieser Version:** alles ist optional und **standardmäßig aus**. Nur
> Administratoren können es benutzen. Die Funktion gehört zum Kern von
> GateControl – das Plugin „Fernzugriff“ (Lizenz) brauchst du dafür nicht.

## Was ist das?

- Dein Server hat **genau einen** SSH-Schlüssel für die Gateways
  (Typ ed25519). Du erzeugst ihn einmal mit einem Klick.
- Der **private Teil** bleibt verschlüsselt auf dem Server. Niemand sieht ihn,
  niemand kann ihn herunterladen.
- Der **öffentliche Teil** geht an die Gateways, bei denen du die Fernwartung
  einschaltest. Das passiert automatisch beim nächsten Abgleich der
  Einstellungen (Config-Pull) – durch den VPN-Tunnel.
- Im Portal klickst du auf der Gateway-Seite auf **„Terminal öffnen“**,
  bestätigst dich noch einmal – und bist auf dem Gateway angemeldet
  (Benutzer `gcadmin`, mit `sudo`).

## Sicherheitsmodell in einfachen Worten

Stell dir den Schlüssel wie einen Hausschlüssel vor, der in einem Tresor im
Server liegt und **den Tresor nie verlässt**:

1. **Nur aus dem Tunnel.** Auf dem Gateway steht vor GateControls Schlüssel
   `from="<Adresse des Servers im VPN>"`. Selbst wenn jemand den Schlüssel
   hätte: von außerhalb des Tunnels nützt er nichts.
2. **Nur Schlüssel, kein Passwort.** Eine Anmeldung mit Passwort gibt es nicht,
   auch nicht als Rückfall. Port-, Agent- und X11-Weiterleitung sind aus.
3. **sshd nur im VPN.** Solange du keinen eigenen Schlüssel eingetragen hast,
   hört SSH auf dem Pi **nur auf der VPN-Adresse** – im Heimnetz ist Port 22
   zu.
4. **Der Host-Key ist gepinnt.** Das Gateway meldet seinen Host-Schlüssel im
   Heartbeat. GateControl verbindet nur mit genau diesem Schlüssel. Weicht er
   ab, wird die Verbindung gesperrt – es gibt kein „trotzdem verbinden“.
5. **Nur Administratoren, mit Bestätigung.** Vor **jeder** Sitzung bestätigst
   du dich noch einmal: mit deinem **Passkey**, sonst mit dem Code deiner
   **2FA-App**. (Wer weder Passkey noch 2FA hat, bestätigt mit dem Passwort –
   richte besser eines von beiden ein.)
6. **Alles steht im Protokoll.** Jede Sitzung steht im Aktivitätslog
   („SSH-Sitzung auf Gateway … gestartet/beendet“), alle Administratoren
   bekommen eine Benachrichtigung. Ist ein Aufzeichnungs-Laufwerk eingerichtet,
   wird die Sitzung aufgezeichnet (nur die Bildschirmausgabe, keine
   Tastatureingaben).
7. **Grenzen.** Eine Sitzung je Gateway und Administrator, Ende nach 30 Minuten
   ohne Eingabe, spätestens nach 8 Stunden.

## Einrichtung

### Schritt 1: Erlauben und Schlüssel erzeugen

1. Öffne **Einstellungen → Sicherheit → Fernwartung per SSH**.
2. Schalte **„SSH-Fernwartung für Gateways erlauben“** ein.
3. Klicke **„Jetzt erzeugen“**.

**Prüfen:** Die Karte zeigt Typ `ed25519`, einen Fingerprint
(`SHA256:…`) und den öffentlichen Teil, der mit `gatecontrol:server` endet.

### Schritt 2: Je Plattform einschalten

| Plattform | Ein/Aus aus dem Portal | Was SSH erreicht |
|---|---|---|
| Raspberry Pi (Image) | ja, automatisch | den Pi selbst (`gcadmin`, `sudo`) |
| Proxmox (LXC, nativ) | ja, automatisch | nur den LXC-Container, **nicht** den Proxmox-Host |
| Linux mit Docker | nein – Zeile von Hand oder einmalig per Passwort | den Rechner, wenn dort SSH läuft |
| Synology NAS | nein – Zeile von Hand oder einmalig per Passwort | DSM, wenn SSH in DSM aktiviert ist |

#### Raspberry Pi

- **Neues Gateway:** Im Assistenten in **Schritt 2 → „Erweitert“** bei
  „SSH-Schlüssel für Fernwartung“ **„GateControl-Schlüssel verwenden“**
  wählen. Der Pi bekommt den Schlüssel nach dem ersten Verbinden – nicht über
  die SD-Karte.
- **Bestehendes Gateway:** Gateway öffnen → Tab **„Funktionen“** → Karte
  **„Fernwartung per SSH“** → Schalter ein.
- Steht dort **„Update nötig“**, ist die Gateway-Version älter als 1.60.0.
  Nach dem Update auf 1.60.0 oder neuer lässt sich die Funktion einschalten.
- Steht dort **„Neues Pi-Image nötig“**, wurde die SD-Karte mit einem Image vor
  1.60.0 geflasht. Die Funktion braucht einen Dienst auf dem Pi selbst. Einmal
  nachrüsten (der Befehl steht an der Karte) oder neu flashen
  ([6.5](06-gateway-aktualisieren.md#65-raspberry-pi-neues-image-flashen)); danach kommen solche Teile mit jedem Update.
- Steht dort **„Kommt mit dem Update“**, hat der Pi den Host-Updater schon: das
  nächste Gateway-Update bringt den Dienst mit.

**Prüfen:** Nach ein bis zwei Minuten zeigt die Karte „Status: SSH an, nur
Schlüssel“ und „Host-Key: gepinnt SHA256:…“.

#### Proxmox (LXC)

Wie beim Pi: Schalter im Tab „Funktionen“. GateControl richtet SSH **nur im
LXC-Container** ein. Lief SSH im Container schon vorher (eigener Zugang),
bleibt es so, wie es ist – GateControl fügt nur seine Zeile hinzu. Fehlt
`openssh-server`, meldet die Karte das; installiere es im Container mit
`apt-get install openssh-server`.

#### Linux mit Docker und Synology

Das Gateway läuft dort in einem Container und darf den SSH-Zugang deines
Rechners **nicht** ändern. Du hast zwei Wege:

1. **„Schlüsselzeile kopieren“** und selbst in `~/.ssh/authorized_keys` des
   gewünschten Kontos eintragen. Gib das Konto im Feld „Benutzerkonto auf dem
   Rechner“ an.
2. **„Einmalig mit Passwort einrichten …“**: GateControl meldet sich einmal mit
   dem Passwort dieses Kontos durch den Tunnel an, trägt seine Zeile ein und
   prüft die Anmeldung mit dem Schlüssel. Beim ersten Mal vergleichst du den
   Fingerprint des Host-Schlüssels. Das Passwort wird **nicht gespeichert**.

Bei Synology muss SSH in DSM eingeschaltet sein (Systemsteuerung → Terminal &
SNMP).

### Schritt 3: Terminal öffnen

1. Gateway öffnen → Tab „Funktionen“ → **„Terminal öffnen“**.
2. Im Dialog steht, ob der Host-Key gepinnt ist und ob aufgezeichnet wird.
3. Bestätige mit Passkey bzw. 2FA-Code → **„Bestätigen und öffnen“**.

**Prüfen:** Das Terminal zeigt oben „SSH · <Gateway> · gcadmin“ und eine
Eingabeaufforderung wie `gcadmin@gw-keller:~$`.

## Schlüssel erneuern bzw. widerrufen

- **Erneuern …** (empfohlen nach 12 Monaten – die Karte erinnert dich):
  GateControl erzeugt einen neuen Schlüssel und verteilt **beide** Zeilen. Der
  alte gilt, bis jedes eingeschaltete Gateway den neuen bestätigt hat. Danach
  wird der alte private Schlüssel gelöscht. Offline-Gateways stehen in der
  Liste als „offline, wartet“ bzw. „noch alt“. Mit **„Jetzt abschließen“**
  beendest du die Erneuerung sofort. Von Hand eingetragene Zeilen (Docker,
  Synology) erneuerst du selbst.
- **Widerrufen …**: Der private Schlüssel wird **sofort gelöscht**. Damit kann
  sich niemand mehr anmelden, offene Sitzungen enden. Die öffentliche Zeile
  verschwindet beim nächsten Abgleich von den Gateways – bis dahin ist sie
  wertlos. Die Liste zeigt „Zeile noch vorhanden“, bis jedes Gateway
  nachgezogen hat.
- **Nur ein Gateway sperren:** Schalte die Fernwartung auf dessen Seite aus.

## Backup-Hinweis (GC_ENCRYPTION_KEY)

Der private Schlüssel ist im Backup enthalten – **verschlüsselt** mit dem
`GC_ENCRYPTION_KEY` deines Servers. Bewahre diesen Wert aus der `.env` sicher
auf (zum Beispiel im Passwort-Manager).

- Wiederherstellung **mit demselben** `GC_ENCRYPTION_KEY`: alles geht weiter.
- Wiederherstellung **mit einem anderen**: Die Karte zeigt
  „Schlüssel nicht lesbar“. Klicke **„Neu erzeugen“**. Der neue öffentliche
  Schlüssel geht beim nächsten Abgleich automatisch an alle Gateways – für die
  Reparatur brauchst du kein SSH.

## Fehlersuche

| Meldung | Was hilft |
|---|---|
| „Update nötig“ | Gateway aktualisieren ([Kapitel 6](06-gateway-aktualisieren.md)). |
| „Kommt mit dem Update“ | Der Pi hat den Host-Updater: das nächste Gateway-Update bringt die Teile auf dem Pi mit ([6.5](06-gateway-aktualisieren.md#65-raspberry-pi-neues-image-flashen)). |
| „Neues Pi-Image nötig“ | Einmal nachrüsten (Befehl an der Karte) oder ein aktuelles Pi-Image flashen ([6.5](06-gateway-aktualisieren.md#65-raspberry-pi-neues-image-flashen)); ein Gateway-Update allein hilft hier nicht. |
| „Wird eingerichtet“ bleibt stehen | Ist das Gateway online? Der Schlüssel kommt mit dem nächsten Abgleich. Auf dem Pi: `journalctl -u gatecontrol-ssh -b`. |
| Fehler „Die VPN-Adresse liegt noch auf keiner Schnittstelle“ | Tunnel prüfen; nach dem nächsten Start des Gateways wird es erneut angewendet. |
| Fehler „openssh-server fehlt“ | Proxmox-LXC: `apt-get install openssh-server`. |
| Terminal: „Host-Schlüssel stimmt nicht“ | Wurde der Pi neu installiert? Dann meldet er seinen neuen Host-Key im nächsten Heartbeat selbst, danach geht es wieder. Sonst: nicht verbinden – das kann ein Angriff sein. |
| Terminal: „Anmeldung abgelehnt“ | Status auf der Gateway-Seite prüfen (Schlüssel angekommen?). Docker/Synology: Zeile im richtigen Konto? |
| „Die Bestätigung hat nicht geklappt“ | Passkey bzw. 2FA-Code noch einmal; nach fünf Fehlversuchen zehn Minuten warten. |
| „Ohne Aufzeichnung“ | Es ist kein Aufzeichnungs-Laufwerk eingerichtet. Die Sitzung läuft trotzdem und steht im Protokoll. |

Auf dem Pi kannst du nachsehen:

```bash
sudo cat /opt/gatecontrol-gateway/gateway-state/ssh-status
journalctl -u gatecontrol-ssh -b
```

## FAQ

#### Kann ich zusätzlich meinen eigenen Schlüssel verwenden?

Ja. Ein eigener Schlüssel (im Assistenten „Eigenen Schlüssel einfügen“ bzw.
`SSH_AUTHORIZED_KEY` in `settings.txt`) bleibt neben GateControls Zeile
bestehen. Dann hört SSH auch im Heimnetz – GateControls Schlüssel gilt
trotzdem nur aus dem Tunnel.

#### Liegt der Schlüssel auf der SD-Karte?

Nein. Auf der Karte liegt nichts davon. Der Pi bekommt nur den öffentlichen
Teil, durch den Tunnel, nach dem ersten Verbinden.

#### Kann ein Plugin den Schlüssel benutzen?

Nein. Der Schlüssel gehört dem Kern. Kein Plugin kann ihn lesen, auflisten oder
damit Sitzungen öffnen.

#### Geht das auch aus der Android- oder Windows-App?

Noch nicht. Die Fernwartung läuft zunächst nur im Browser.

#### Was passiert mit offenen Sitzungen, wenn ich ausschalte?

Sie enden sofort. Beim nächsten Abgleich verschwindet GateControls Zeile vom
Gateway; ohne eigenen Schlüssel schaltet der Pi SSH wieder ab.

#### Wo steht die Technik dahinter?

In [feature-gateway-ssh.md](../feature-gateway-ssh.md) und im
[Gateway-Repository](https://github.com/CallMeTechie/gatecontrol-gateway/blob/main/docs/deployment/raspberry-pi.md).
