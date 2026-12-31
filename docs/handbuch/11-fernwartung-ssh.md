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
   richte besser eines von beiden ein.) Ein neuer Passkey oder eine neue 2FA
   zählt hier erst **24 Stunden** nach dem Einrichten; bis dahin bestätigst du
   wie bisher. Entfernst du selbst deinen letzten Passkey bzw. deine 2FA, genügt
   das Passwort hier ebenfalls erst nach 24 Stunden.
6. **Alles steht im Protokoll.** Jede Sitzung steht im Aktivitätslog
   („SSH-Sitzung auf Gateway … gestartet/beendet“), alle Administratoren
   bekommen eine Benachrichtigung. Ist ein Aufzeichnungs-Laufwerk eingerichtet,
   wird die Sitzung aufgezeichnet (nur die Bildschirmausgabe, keine
   Tastatureingaben).
7. **Grenzen.** Eine Sitzung je Gateway und Administrator, Ende nach 30 Minuten
   ohne Eingabe, spätestens nach 8 Stunden. Meldest du dich in GateControl ab,
   enden auch die Terminals, die du aus dieser Anmeldung geöffnet hast. Was in
   tmux läuft, läuft auf dem Gateway weiter. Wird dir der Zugang entzogen oder
   das Gateway gesperrt, endet die Sitzung sofort.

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

### Schritt 4: Dateien ansehen und übertragen (freiwillig)

Ohne Befehle zu tippen, kannst du auch Dateien auf dem Gateway ansehen, hoch-
und herunterladen, umbenennen und löschen.

1. Öffne **Einstellungen › Fernwartung per SSH** und schalte **Dateien auf
   Gateways erlauben** ein. Der Schalter ist am Anfang aus.
2. Klicke auf der Gateway-Seite unter **Funktionen** auf **Dateien** und
   bestätige wie beim Terminal. Ist das Terminal schon offen, findest du
   **Dateien** auch dort.

Das solltest du wissen:

- Gelöschtes liegt 30 Tage im **Papierkorb** und lässt sich zurückholen.
- Für Dateien, die dem System gehören, gibt es **Als Administrator öffnen**. Ein
  roter Balken zeigt, solange das gilt.
- Dateien, die das nächste Update des Gateways ersetzt, sind markiert.
- Wer was hoch- oder herunterlädt, ändert oder löscht, steht im Protokoll. Der
  Inhalt steht dort nie.
- Nach 30 Minuten ohne Benutzung ist Schluss. Ausschalten beendet die Dateien
  sofort.

### Kopieren und Einfügen im Terminal

Das gilt für jedes SSH-Terminal von GateControl, auch im Plugin „Fernzugriff“.

- **Markieren und kopieren:** Halte die linke Maustaste gedrückt und ziehe über
  den Text. Beim Loslassen erscheint direkt daneben ein kleines Menü mit
  **„Kopieren“** und **„Einfügen“**. Esc oder ein Klick daneben schließt es, du
  kannst auch einfach weitertippen.
- **Rechtsklick** öffnet dasselbe Menü, dazu **„Alles markieren“**. Mit
  Umschalttaste + Rechtsklick kommt das Menü des Browsers.
- **Programme mit eigener Maus** (Claude Code, vim, tmux mit Maus): Ziehen
  markiert auch dort, Klicks und Scrollen gehen an das Programm. Braucht ein
  Programm das Ziehen selbst (zum Beispiel, um tmux-Bereiche zu verschieben),
  schalte unten **„Markieren“** aus – der Browser merkt sich das. Dann markierst
  du mit gehaltener Umschalttaste (Mac: Wahltaste ⌥), und unser Menü kommt mit
  Umschalttaste + Rechtsklick. Der Knopf ist nur zu sehen, solange ein Programm
  die Maus benutzt.
- **Tasten:** Kopieren mit `Strg+Umschalt+C` oder `Strg+Einfg` (Mac `⌘C`),
  einfügen mit `Strg+Umschalt+V` (Mac `⌘V`). `Strg+C` kopiert, wenn sichtbar
  Text markiert ist; beim nächsten Druck bricht es wie gewohnt das Programm ab.
  `Strg+V` geht weiter an das Programm.
- **Handy:** Halte den Finger lange auf ein Wort und ziehe weiter, um mehr zu
  markieren. Nach dem Loslassen kommt dasselbe Menü.
- **Umbrüche:** Zeilen, die das Terminal umbricht, werden als eine Zeile kopiert,
  Leerzeichen am Ende fallen weg. Bricht ein Programm selbst um (auch tmux),
  bleiben dessen Umbrüche stehen.
- **„Nur ansehen“** kann kopieren, aber nicht einfügen.
- Programme auf dem Gerät können deine Zwischenablage weder lesen noch
  beschreiben.

## Den Schlüssel auch im Fernzugriff verwenden

Derselbe Schlüssel ist im Plugin **„Fernzugriff“** die Anmeldeart
**„GateControl-Schlüssel“** – für SSH-Geräte und für Rechner mit dem
Linux-Agent. Der Schalter **„Auch im Fernzugriff verwenden“** in der Karte ist
standardmäßig an (er wirkt nur, solange die Fernwartung erlaubt ist).

- **Wählen** darf den GateControl-Schlüssel nur ein Administrator. Wer ein
  Gerät benutzen darf, regeln wie bisher die Rechte des Geräts.
- **Eintragen:** „Automatisch eintragen“ (einmal Benutzer und Passwort, der
  Host-Schlüssel wird zuerst geprüft, das Passwort wird nicht gespeichert) oder
  „Zeile selbst eintragen“ (kopieren, auf dem Gerät einfügen, „Testen“).
- **Umstellen:** Ein Gerät mit eigenem Gerätschlüssel stellst du per Knopf
  „Auf GateControl-Schlüssel umstellen“ um – ohne Passwort, GateControl meldet
  sich mit dem alten Schlüssel an.
- **Sicher:** Das Plugin kennt nur den Verweis „GateControl-Schlüssel“, nie den
  Schlüssel. GateControl setzt ihn erst beim Verbinden ein, nur für eingetragene
  Geräte mit angeheftetem Host-Schlüssel und nie für ein Gateway. Jede Zeile
  gilt nur von der Adresse des Servers (`from=`), ohne Weiterleitung und ohne
  `~/.ssh/rc` (`no-user-rc`).

**Gateways im Fernzugriff:** Gateways mit eingeschalteter Fernwartung erscheinen
im Fernzugriff von selbst (Abzeichen „Fernwartung“). „Terminal öffnen …“ öffnet
das Terminal von GateControl: Es fragt zuerst nach deiner Bestätigung (Passkey,
2FA-Code oder Passwort), es gilt eine Sitzung je Gateway und Person, die Sitzung
wird aufgezeichnet (abwählbar) und steht im Aktivitätslog mit dem Vermerk
„über Fernzugriff“. Standardmäßig sehen Gateways dort nur Administratoren. Mit
**„Gateways im Fernzugriff freigeben“** (standardmäßig aus) kannst du ein
Gateway im Fernzugriff an Nutzer freigeben – die Bestätigung bleibt.

**Wird verwendet von:** Die Karte zählt Gateways, Agent-Rechner und Geräte, an
denen die Zeile steht. „Liste“ zeigt jede Stelle mit ihrem Zustand – auch
„Zeile noch vorhanden“ nach einem Widerruf (mit „Entfernen“ und „Vergessen“).

## Schlüssel wechseln bzw. widerrufen

- **Schlüssel wechseln …** (empfohlen nach 12 Monaten – die Karte erinnert
  dich): GateControl erzeugt einen neuen Schlüssel. Bis zum Abschluss gelten
  beide.
  - Gateways (Pi, Proxmox) holen ihn mit dem Abgleich.
  - Agent-Rechner mit aktuellem Agent bekommen ihn mit dem Heartbeat.
  - Bei Docker/Synology, bei Geräten und bei älteren Agents meldet sich
    GateControl mit dem alten Schlüssel an und trägt den neuen ein – **ohne
    Passwort**. Ein Job versucht es alle 5 Minuten erneut, bei Offline-Zielen
    auch über Tage.
  - Die Karte zeigt den Fortschritt („7 von 9“) und je Ziel „fertig“, „wartet“,
    „offline, wartet“, „alt aktiv, neu fehlt“, „fehlt“ oder „Update nötig“.
    „Offene erneut versuchen“ startet sofort einen Lauf.
  - Sind alle fertig, schließt GateControl selbst ab, löscht den alten privaten
    Schlüssel und nimmt die alte Zeile überall heraus.
  - **„Jetzt abschließen …“** geht jederzeit, aber nur mit **Warnliste** und
    Häkchen „Ich habe die Liste gelesen“: Gateways mit Abgleich „kommen nach“,
    alle anderen offenen Ziele sind danach ausgesperrt, bis du die Zeile neu
    einträgst (im Fernzugriff „Mit Passwort eintragen …“).
  - Läuft ein Wechsel länger als 14 Tage, erscheint ein Hinweis.
- **Widerrufen …**: Der private Schlüssel wird **sofort gelöscht**. Damit kann
  sich niemand mehr anmelden, offene Sitzungen enden – auch im Fernzugriff. Mit
  dem Häkchen **„Zeilen vorher überall entfernen (Versuch)“** meldet sich
  GateControl vorher bei Geräten, Docker/Synology und älteren Agents an und
  nimmt die Zeile heraus. Bei Verdacht auf Abfluss widerrufst du ohne Häkchen
  sofort. Die öffentliche Zeile verschwindet beim nächsten Abgleich von den
  Gateways – bis dahin ist sie wertlos. Die Liste zeigt „Zeile noch
  vorhanden“, bis jede Stelle nachgezogen hat.
- **Nur ein Gateway sperren:** Schalte die Fernwartung auf dessen Seite aus.
- **Gateway gelöscht:** Offene Sitzungen enden, der angeheftete Host-Schlüssel
  wird mit gelöscht.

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
| „Die Bestätigung hat nicht geklappt“ | Passkey bzw. 2FA-Code noch einmal; nach fünf Fehlversuchen zehn Minuten warten. Ein Passkey zählt erst 24 Stunden nach dem Einrichten. |
| Terminal: „Der Browser gibt die Zwischenablage nicht frei“ | Mit `Strg+Umschalt+V` (Mac `⌘V`) einfügen oder dem Browser den Zugriff auf die Zwischenablage für diese Seite erlauben. |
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

Lesen nie. Der Schlüssel gehört dem Kern, kein Plugin kann ihn lesen, auflisten
oder exportieren. Das Plugin „Fernzugriff“ darf ihn als Anmeldeart verwenden
(Schalter „Auch im Fernzugriff verwenden“): Es kennt nur den Verweis,
GateControl setzt den Schlüssel beim Verbinden selbst ein – nur für
eingetragene Geräte mit angeheftetem Host-Schlüssel, nie für ein Gateway.
Gateways öffnet auch das Plugin nur über das Terminal von GateControl mit
Bestätigung.

#### Geht das auch aus der Android- oder Windows-App?

Noch nicht. Die Fernwartung läuft zunächst nur im Browser.

#### Was passiert mit offenen Sitzungen, wenn ich ausschalte?

Sie enden sofort. Beim nächsten Abgleich verschwindet GateControls Zeile vom
Gateway; ohne eigenen Schlüssel schaltet der Pi SSH wieder ab.

#### Wo steht die Technik dahinter?

In [feature-gateway-ssh.md](../feature-gateway-ssh.md) und im
[Gateway-Repository](https://github.com/CallMeTechie/gatecontrol-gateway/blob/main/docs/deployment/raspberry-pi.md).

Weiter mit [Kapitel 12: KI-Assistent](12-ki-assistent.md) – Fragen stellen, statt zu suchen.
