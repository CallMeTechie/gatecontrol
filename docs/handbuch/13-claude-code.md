# 13. MCP-Zugang für Claude Code

[← KI-Assistent](12-ki-assistent.md) · [Inhaltsverzeichnis](README.md)

**Claude Code** ist ein KI-Werkzeug, das auf deinem Rechner arbeitet. Du kannst
ihm erlauben, in GateControl nachzusehen und Änderungen vorzuschlagen. Dann
fragst du es zum Beispiel: „Warum ist das Gateway weg?“ oder sagst: „Schalte die
Vorschau für den Kunden ein.“

**MCP** ist die Schnittstelle, über die solche KI-Werkzeuge mit GateControl
sprechen. Deshalb heißt die Seite dazu **„MCP-Zugang“**.

> **Gut zu wissen:** Was ins Internet geht, bestätigst du **immer selbst** mit
> Passkey oder 2FA-Code. Felder mit Schlüsseln oder Passwörtern bekommt Claude
> nie. Nach dem Update ist alles **aus**.

## Was du brauchst

- einen Linux-Rechner mit dem Agenten von GateControl, auf dem Claude Code läuft,
- ein Konto als Administrator,
- einen **Passkey** oder eine **2FA-App**. Ein Passwort genügt nicht. Dein
  erster zählt hier nach 24 Stunden, ein weiterer nach 7 Tagen,
- eine Lizenz, die API-Zugänge enthält.

## Verbinden

1. Öffne **Einstellungen → MCP-Zugang** und klicke beim Linux-Rechner auf
   **„Öffnen“**. Du kommst auch über **Peers / Clients** hin: beim Rechner
   auf „⋯“ und **„MCP-Zugang“**.
2. Klicke auf **„Claude Code verbinden“**.
3. Gib das Konto ein, unter dem Claude Code auf dem Rechner läuft. `root` geht nicht.
4. Bestätige mit deinem Passkey oder dem Code deiner 2FA-App. Das geht nicht
   auf dem Rechner selbst, denn dort arbeitet Claude. Nimm zum Beispiel dein Handy.
5. Führe den angezeigten Befehl auf dem Rechner aus, unter genau diesem Konto.
   Darin steht kein Schlüssel.
6. Starte Claude Code neu.

**Prüfen:** Auf der Seite steht „Claude ist verbunden“.

## Was Claude darf

Für jeden Bereich stellst du ein, was gilt:

| Bereich | Was dazugehört | Möglich |
|---|---|---|
| Nachsehen | Zustand, Listen, Protokolle | Allein, Aus |
| Webadressen, nur im VPN | für diesen Rechner anlegen und schließen | Allein, Fragen, Aus |
| Ins Internet öffnen | Webadressen und Hosts anlegen, ändern, ein- und ausschalten, löschen; festlegen, wer hineinkommt | Fragen, Aus |
| Geräte und Gateways | Namen, Notizen, Tags und Standorte ändern, Gateways prüfen und aktualisieren, Gateway-Verbünde einrichten, Geräte ein- und ausschalten | Allein, Fragen, Aus |
| Heimnetz | Sensoren umbenennen, Geräte und Drucker suchen, Zigbee und WLAN messen, Funktionen eines Gateways schalten, Werbefilter, Adressvergabe, Notleitung und WLAN-Wächter einstellen | Allein, Fragen, Aus |
| Sicherung und Updates | Sicherung starten und prüfen, GateControl aktualisieren | Fragen, Aus |
| Server und Schutz | DNS-Server für alle Geräte ändern, auf Probe | Fragen, Aus |

„Allein“ heißt: ohne dich zu fragen. An deinen eigenen Geräten fragt Claude trotzdem.
Es fragt auch immer, bevor es ein Gerät ein- oder ausschaltet, seinen Namen im VPN
ändert oder die Liste der Standorte bearbeitet. Deine eigenen Geräte und den Rechner,
auf dem es arbeitet, kann es gar nicht ausschalten.

An deinen Webadressen fragt Claude bei jeder Änderung, auch wenn sie nur im VPN
gelten. Stellt es etwas ins Internet, ist das immer eine eigene Anfrage mit einer
Warnung. Ist eine Adresse schon im Internet, warnt die Seite auch, wenn Claude sie nur
woanders hinführt. Adressen, über die du GateControl selbst erreichst, kann es nicht
ändern.

Claude kann auch ändern, **wer hineinkommt**: die Anmeldung vor einer Webadresse,
welche Geräte sie erreichen, zu welchen Zeiten, und Freigabe-Links beenden. Kommen danach
mehr Leute hinein als vorher, steht das als eigene Anfrage da. Prüfe bei einer Anmeldung
die E-Mail-Adresse: Wer sie liest, bekommt den Code. Passwörter kann Claude weder sehen
noch setzen.

Hattest du Claude schon verbunden, sind die neuen Bereiche **aus**, bis du sie
einschaltest.

Kann Claude nach einem Update in einem Bereich mehr als vorher, fragt es dort
wieder, bis du „Allein“ neu wählst. Ändert es in kurzer Zeit sehr viel, fragt es
bei allem, bis du etwas bestätigst.

### Gateways aktualisieren und verbinden

Ein **Gateway-Verbund** heißt auf der Seite „Gateways“ **Pool**: Fällt ein Gateway aus,
springt das nächste ein. Claude kann Verbünde anlegen, ändern und auflösen und die Software
eines Gateways aktualisieren. Dafür fragt es **immer**, auch wenn der Bereich auf „Allein“
steht oder du ihm Zugriff auf Zeit gegeben hast.

- **Update:** Das Gateway ist danach einige Minuten weg. Die Seite sagt dir vorher, ob zu
  Hause das Internet fehlen kann und welches Gateway solange einspringt.
- **Nie zwei zugleich:** Gateways im selben Verbund oder Heimnetz aktualisiert GateControl
  nacheinander. Das nächste geht erst, wenn das erste wieder arbeitet. Das gilt auch, wenn
  du selbst auf „Update“ tippst.
- **Verbund auflösen:** Führen Webadressen darüber, hängen sie danach an einem einzigen
  Gateway. Das lässt sich nicht zurücknehmen.
- **Port eines Gateways:** Ändere ihn nur, wenn er am Gateway selbst genauso eingestellt ist.
  Alle Webadressen des Gateways landen bei dem Programm, das an diesem Port läuft.

#### „Das Gateway hat nicht geantwortet“

Das Update kann trotzdem laufen. Starte es nicht noch einmal, sondern sieh nach ein paar
Minuten auf der Seite „Gateways“ nach, welche Version dort steht.

### Sicherung und Updates

Claude kann eine Sicherung starten, die neueste auf einem Speicherziel prüfen und
GateControl aktualisieren. Dafür fragt es **immer**, auch bei Zugriff auf Zeit. War der
Rechner schon verbunden, ist dieser Bereich zuerst aus; schalte ihn bei Bedarf auf „Fragen“.

- **Sicherung starten:** Die Seite sagt dir, wohin die Sicherung geht und ob dafür eine
  ältere gelöscht wird.
- **Sicherung prüfen:** GateControl holt die Sicherung vom Speicherziel und öffnet sie zur
  Probe. Das Ergebnis steht danach in der Anfrage. Eine Sicherung, die nur auf dem Server
  liegt, lässt sich so nicht prüfen.
- **GateControl aktualisieren:** Der Server ist danach einige Minuten weg, das VPN wird
  getrennt und verbindet sich wieder. Ist die letzte Sicherung älter als ein Tag, warnt dich
  die Seite. Starte dann zuerst eine neue.

Sicherungen einspielen oder löschen und Protokolle löschen kannst nur du selbst.

### Im Heimnetz

Ohne Rückfrage darf Claude hier nur suchen und messen, wenn du den Bereich auf „Allein“
stellst. Bei allem anderen fragt es **immer**. Die Seite schreibt vorher aus, was sich ändert.

| Thema | Was Claude einstellen kann |
|---|---|
| Sensoren und Funktionen | Sensoren umbenennen, Funktionen eines Gateways ein- und ausschalten, den Zwischenspeicher leeren, die Internetleitung messen |
| Werbefilter | ein und aus, Quad9 oder Cloudflare, Ausnahmen, Sperrlisten und Zeiten für alle Geräte |
| Fernseher | zum Haushaltsgerät machen |
| Adressvergabe (DHCP) | Bereich, vorbereiten, ein und aus, einspringende Gateways |
| Haus-Failover | Adresse, Gateways und Datenvolumen, ein und aus |
| Notleitung | Ersatzrouter, ein und aus, Datenvolumen |
| WLAN-Wächter | ein und aus, ab wann er Alarm gibt, Funksensor |
| Zigbee | Geräte anlernen und entfernen, den Kanal nachts wechseln |

**Zigbee:**

- **Anlernen:** Das Netz ist 3 Minuten offen. Drücke in dieser Zeit den Kopplungsknopf am
  neuen Gerät.
- **Entfernen:** geht nur mit zigbee2mqtt.
- **Kanal wechseln:** geht nur mit deCONZ und immer erst nachts um 03:00 Uhr. Bis dahin kannst
  du den Wechsel abbrechen. Ist dann zum Beispiel der Hausalarm scharf oder der Zugang für
  Claude ausgeschaltet, entfällt er, und du bekommst eine Mitteilung. Danach musst du vielleicht ein oder zwei Geräte neu koppeln.

**Geräte und Personen:** Welche Geräte zu Hause sind, sieht Claude nicht. Deshalb kann es
noch keine Profile für Personen ändern, keinem Gerät eine feste Adresse geben, keines
umbenennen und keinen WLAN-Alarm als gesehen markieren. Mach das selbst in GateControl.

**Das trägst nur du selbst ein:** einen eigenen DNS-Server. Er sähe jede Seite, die deine
Geräte aufrufen.

#### Werbefilter

Wird etwas lockerer, steht auf der Seite, was danach nicht mehr gesperrt ist, bei Zeiten mit
Wochentag und Uhrzeit. Lies das genau, wenn Kinder betroffen sind. Wechselst du von Quad9 zu
Cloudflare, sperrt der Anbieter selbst keine bekannten Schadseiten mehr.

Hast du mehrere Gateways zu Hause, gilt der Filter für alle. Sind sie verschieden
eingestellt, ändert Claude nichts. Wähle dann zuerst selbst im Reiter „DNS-Filter“ eines der
Gateways, welcher Filter gilt. Diese Wahl kann Claude dir nicht abnehmen.

#### Eine gesperrte Seite kurz erlauben

Claude kann eine Seite für eine Stunde auf einem deiner eigenen VPN-Geräte erlauben. Du
bestätigst das jedes Mal. Als gefährlich gemeldete Seiten bleiben gesperrt. Andere
Administratoren sehen dabei nur „eine Seite“ und das Gerät. Ablehnen können sie trotzdem.

#### Fernseher

Ein Haushaltsgerät gehört niemandem. Mails, Chats und Notizen der Person sind dort nicht mehr
zu sehen. Was du für den Fernseher selbst freigegeben hast, bleibt für alle erreichbar, die
davor sitzen. Die Seite nennt diese Adressen. Zurück geht es nur von Hand.

#### Adressvergabe und Haus-Failover

- **Einschalten:** Das Gateway fängt erst an, wenn du die Adressvergabe im Heimrouter
  ausgeschaltet hast.
- **Ausschalten:** Danach vergibt niemand mehr Adressen, bis du sie im Heimrouter wieder
  einschaltest. Geräte verlieren sonst nach und nach ihre Verbindung, auch dein Handy im WLAN.
- **Neuer Bereich:** Geräte mit einer Adresse außerhalb bekommen bald eine andere. Feste
  Adressen bleiben.

Claude lehnt ab, was dein Netz stören würde: einen Bereich mit der festen Adresse eines anderen
Gateways, das Ausschalten der Adressvergabe bei eingeschaltetem Haus-Failover und neue
einspringende Gateways, solange das erste offline ist. Kommt das erste nicht wieder, gib die
Adressvergabe an den Heimrouter zurück und richte sie auf einem anderen Gateway neu ein.
Mehr dazu in Kapitel
[9. Adressvergabe](09-adressvergabe-dhcp.md).

#### Notleitung

Läuft das Gateway gerade über die Notleitung, ändert Claude an ihr nichts. Sonst wäre das
Gateway womöglich weg. Ist das Datenvolumen eines Monats verbraucht, pausiert der Tunnel
bis zum nächsten Monat. Alarme kommen weiter an. Mehr dazu in Kapitel
[8. Notleitung](08-notleitung.md).

### Netzänderung auf Probe

Manche Änderungen können dir den Weg zu GateControl oder zu einem Gateway abschneiden:

- die DNS-Server für alle Geräte (Bereich „Server und Schutz“),
- der Werbefilter zu Hause, ein oder aus,
- Ersatzrouter und Schalter der Notleitung.

Sie gelten nach deiner Bestätigung zuerst **3 Minuten auf Probe**:

1. Probiere aus, ob alles funktioniert. Die Seite sagt dir, womit.
2. Drücke **„Passt so“**. Dann bleibt die Änderung.
3. Drückst du nichts oder kommst du nicht mehr auf die Seite, stellt GateControl den
   alten Stand nach 3 Minuten selbst wieder her. Du musst nichts tun.

Änderst du in dieser Zeit dieselbe Einstellung selbst, gilt deine. Es läuft immer nur eine
Probe.

#### DNS-Server für alle Geräte

Lies vor dem Bestätigen die Hinweise auf der Seite. Ein DNS-Server sieht, welche Seiten
deine Geräte aufrufen, und kann falsche Antworten geben. Das merkst du beim Ausprobieren
nicht. Übernommen werden die Server von der GateControl-App auf Handys, Tablets, Fernsehern
und Windows-PCs. Alle anderen Geräte und solche mit eigenen DNS-Servern behalten ihre.

Probiere es mit einem Gerät mit der GateControl-App aus, das mit dem VPN verbunden ist.
Bittet dich die Seite darum, verbinde das VPN einmal neu.

Verbundene Geräte holen den alten Stand von selbst, wenn sie GateControl erreichen. Findet
eines keine Seiten mehr, schalte das VPN dort einmal aus und wieder ein.

Lade während der Probe keine WireGuard-Datei und keinen QR-Code: Der neue DNS-Server
bleibt darin dauerhaft stehen.

#### Werbefilter und Notleitung

„Passt so“ geht erst, wenn das Gateway die Änderung übernommen hat, meist nach ein paar
Sekunden. Ist es offline, hat die Probe dort noch nicht begonnen. Die 3 Minuten laufen trotzdem.

Beim Werbefilter öffne zu Hause im WLAN eine Seite, am besten ohne VPN. Steht das Gateway als
DNS-Server im Heimrouter, leere dort das Feld, **bevor** du den Filter ausschaltest. Sonst
finden deine Geräte keine Seiten mehr.

Springt während der Probe die Notleitung ein, wird sie nicht zurückgestellt, solange das
Gateway darüber läuft. Du bekommst eine Mitteilung. GateControl stellt zurück, sobald der
Hauptanschluss wieder läuft. Du kannst vorher **„Passt so“** drücken oder **„Trotzdem jetzt
zurückstellen“**. Geht die alte Einstellung nicht, ist das Gateway dann weg, bis der
Hauptanschluss wieder läuft.

### Domain für Claude

Lege fest, unter welcher Domain Claude Adressen ohne Rückfrage anlegen darf, zum
Beispiel `werkstatt.example.com`. Solche Adressen gelten nur im VPN und führen
nur zu diesem Rechner. Ohne Domain fragt Claude bei jeder Adresse.

> **Gut zu wissen:** Bei einer öffentlichen Domain steht jeder Name danach
> dauerhaft in öffentlichen Listen, auch wenn die Adresse nur im VPN gilt.

Adressen im Internet schließen sich nach 24 Stunden von selbst, spätestens nach
7 Tagen. Das gilt auch, wenn Claude gestoppt ist, und auch, wenn du die Adresse
geändert hast. Soll sie bleiben, öffne sie unter **Domains / Routen** und klicke
auf **„Behalten“**. Dann gehört sie dir, und Claude schließt sie nicht mehr.
Spielst du später eine ältere Sicherung ein, gilt wieder das alte Ende. Klicke dann
noch einmal auf **„Behalten“**.

> **Gut zu wissen:** Dein Programm sieht bei jedem Aufruf die VPN-Adresse von
> GateControl, nicht die des Besuchers. Lässt es Zugriffe aus dem VPN ohne
> Anmeldung zu, gilt das für jeden, der die Webadresse öffnen kann.

## Wenn Claude um Erlaubnis bittet

1. Dein Handy meldet sich mit „Claude bittet um Erlaubnis“. Tippe auf **„Ansehen“**
   und melde dich an. Du findest die Anfrage auch unter
   **Einstellungen → MCP-Zugang**.
2. Lies, was sich ändert. Diese Angaben schreibt GateControl. Was Claude dazu
   schreibt, steht getrennt darunter.
3. Tippe auf **„Mit Passkey bestätigen“** oder auf **„Ablehnen“**.

Hat Claude ein Gerät umbenannt, steht dort eine Woche lang auch der alte Name.

Bei einer neuen Adresse im Internet kannst du **„Lieber mit Anmeldung davor“**
wählen. Dann kommt nur hinein, wer den Code aus deinem Postfach hat. Dafür braucht
GateControl einen Mailserver.

Die Bestätigung gilt nur für genau diese Änderung. Ist inzwischen etwas anders,
geschieht nichts. Ohne Antwort verfällt die Anfrage nach 15 Minuten.

## Etwas zurücknehmen

Öffne **„Protokoll“** und klicke bei der Änderung auf **„Rückgängig“**. Du siehst,
was dann gilt, und bestätigst es. Das geht auch, wenn Claude gestoppt oder
ausgeschaltet ist. Hat inzwischen jemand dieselbe Stelle geändert, geschieht nichts.

## Nachsehen, was es getan hat

**„Protokoll“** zeigt jede Änderung und wer sie erlaubt hat. Dazu steht dort je
Stunde, wie oft Claude nachgesehen hat und was genau.
Was es dabei gesehen hat, wird nicht gespeichert. Dort steht auch, wer den
Zugang geändert hat.

## Ausschalten und stoppen

- Der Schalter oben schaltet diesen einen Zugang aus. Das wirkt sofort.
- **„Alles stoppen“** sperrt Claude auf allen Rechnern. Wieder erlauben kannst
  du es nur mit Passkey oder 2FA-Code.

Von selbst geht ein Zugang aus, wenn sich deine Anmeldung ändert (Passwort,
E-Mail-Adresse, Passkey, 2FA) oder der Rechner (Adresse, Schlüssel, Besitzer,
Agent). Du bekommst eine Mitteilung und schaltest ihn danach wieder ein.

Entfernst du einen Zugang, bleiben seine Webadressen. Das Fenster zeigt dir,
welche das sind. Mit **„Mit schließen“** verschwinden sie gleich mit.

## In der Claude-App und in Cloud-Sitzungen

Claude kann auch ohne deinen Rechner in GateControl nachsehen: von claude.ai, vom Handy und
aus Cloud-Sitzungen. Das ist ein eigener Zugang aus dem Internet und nach dem Update **aus**.

### Einschalten

Du brauchst einen **Passkey**, der schon zählt. Ein Passwort oder eine 2FA-App genügt hier
nicht. Hast du noch keinen, führt dich die Seite hin.

1. Öffne **Einstellungen → MCP-Zugang** und klicke bei „Claude über das Internet“ auf
   **„Einrichten“**, dann auf **„Einschalten“**.
   Das geht nicht von einem Rechner aus, auf dem Claude Code arbeitet. Nimm zum Beispiel dein Handy.
2. Prüfe den vorgeschlagenen Namen, zum Beispiel `claude.example.com`. Hat deine Domain einen
   Platzhalter-Eintrag (`*`), musst du nichts weiter tun. Sonst sagt dir die Seite, welchen
   Eintrag du bei deinem DNS-Anbieter anlegst.
3. Wähle den Passkey, mit dem du bestätigen willst. Nimm einen auf einem anderen Gerät als
   dem, an dem du mit Claude arbeitest.
4. Kopiere deine Adresse und öffne in Claude die Connectors. Klicke auf **„+ Hinzufügen“**,
   dann auf **„Benutzerdefinierten Connector hinzufügen“**. Setze die Adresse ein, klicke auf
   **„Weiter“** und dann auf **„Hinzufügen“**. Dafür hast du 30 Minuten.
5. Claude öffnet eine Seite von GateControl. Wähle, was Claude sehen darf, und stimme mit dem
   Passkey zu.

> **Wichtig:** Stimme nur zu, wenn du gerade selbst in Claude auf „Verbinden“ gedrückt hast.
> Gib deine Adresse nicht weiter.

### Was Claude sieht

Du erlaubst jeden Abschnitt einzeln: Zustand und Störungen, Webadressen, Geräte und Gateways,
Heimnetz, Plugins. Abschalten wirkt sofort, Einschalten bestätigst du mit dem Passkey.

- Ob das Gerät einer Person gerade online ist, sieht Claude hier nie.
- Störungen nennen die betroffene Webadresse nur, wenn du auch „Webadressen“ erlaubst.
- Was Claude nachsieht, geht an Anthropic und steht danach in deinen Unterhaltungen.

### Was Claude ändern darf

Am Anfang nichts. Auf der Seite stellst du jeden Bereich auf **„Fragen“** oder **„Aus“**:

| Bereich | Was dazugehört |
|---|---|
| Webadressen ändern | im VPN anlegen, umbenennen, woanders hinführen, ein- und ausschalten |
| Ins Internet öffnen | alles, was danach jeder erreichen kann, auch Änderungen an Geräten und Verbünden, über die eine offene Webadresse führt |
| Geräte und Gateways | Namen, Tags, ein- und ausschalten, Updates von Gateways, Verbünde |
| Heimnetz | Adressvergabe, Haus-Failover, Notleitung, Zwischenspeicher |

- Claude fragt **jedes Mal**. „Allein“ und „Zugriff auf Zeit“ gibt es hier nicht.
- Es gilt nur der Passkey, den du beim Einrichten gewählt hast. Ein Code aus der 2FA-App genügt nicht.
- Ändern kann Claude nur, was es auch sehen darf.
- **Löschen** kann Claude hier nichts. Was es angelegt hat, nimmst du selbst im Protokoll mit
  **„Rückgängig“** zurück.
- Außen vor bleiben: wer hineinkommt, Schutz und Werbefilter, Personen, Zigbee und Smart Home,
  der Server und Sicherungen.

Auf der Seite der Anfrage steht oben, dass sie über das Internet kam. Bestätige sie nur, wenn du
gerade selbst mit Claude daran arbeitest.

### Verlängern und beenden

- Der Zugang gilt **30 Tage**. In der letzten Woche erscheint **„Verlängern“**. Zum Verlängern
  entfernst du den Connector in Claude und fügst ihn neu hinzu.
- **„Beenden“** nimmt einer Person den Zugang, **„Ausschalten“** allen. Jeder Administrator
  kann beides. Danach verbindet ihr Claude neu. Den Connector in Claude entfernst du dort selbst.
- Nach **„Alles stoppen“**, nach einer geänderten Anmeldung und nach dem Einspielen einer
  Sicherung ist der Zugang ebenfalls zu Ende.

> **Wichtig:** Willst du den Namen auf einen anderen Server umziehen oder die Domain abgeben,
> klicke **vorher** auf „Ausschalten“. Sonst schickt Claude seine Schlüssel an den, der den Namen
> danach hat.

## „Neuer Passkey für dein Konto“

Diese Mitteilung bekommst du, wenn für dein Konto ein Passkey oder eine 2FA-App
dazukommt. Warst du das, musst du nichts tun. Warst du es nicht, drücke auf
**„Das war ich nicht“**. Das geht ohne Anmeldung. Danach

- ist Claude überall gestoppt,
- bist du überall abgemeldet,
- ist das Neue entfernt.

Zwei Ausnahmen gibt es:

- **Es zählt schon.** Dann bleibt es, und eine zweite Mitteilung sagt dir, was
  zu tun ist: anmelden, entfernen, Passwort ändern.
- **Es ist das Einzige.** Dann bleibt es ebenfalls, zählt aber nie für Claude.
  Hat ein Fremder für dich eine 2FA-App eingerichtet und du hattest vorher
  keine, kommst du mit deinem Passwort allein nicht mehr hinein. Bitte dann
  einen anderen Administrator, deine 2FA unter **Benutzer** zurückzusetzen, und
  ändere dein Passwort.

> **Tipp:** Richte zwei Wege ein, zum Beispiel einen Passkey am Handy und eine
> 2FA-App. Dann verlierst du den Zugang nicht, wenn einer wegfällt.

## Was du wissen solltest

- Claude sieht echte Namen, Adressen und Protokollzeilen aus deinem Netz. Sie
  gehen an den Anbieter von Claude.
- Was einzelne Personen getan haben, sieht es nicht: Aktivitäten, Anmeldungen,
  aufgerufene Webadressen und Geräte im Heimnetz bleiben verborgen.
- GateControl nimmt heraus, was wie ein Passwort oder Schlüssel aussieht. Ganz
  sicher ist das bei Freitext nicht. Schreibe Passwörter deshalb nie in Namen
  oder Beschreibungen.
- Jedes Programm im selben Konto des Rechners kann den Zugang mitbenutzen, und
  `root` auf diesem Rechner auch.
- Der Zugang eines Rechners geht nur über das VPN. Aus dem Internet erreichbar ist nur der
  Zugang für die Claude-App, und nur, wenn du ihn einschaltest.
- Nach 600 Abfragen in einer Stunde wartet Claude bis zur nächsten vollen Stunde.

## Fehlersuche

#### Claude sagt, es kann gerade nichts ändern

- **Gateways werden angeglichen:** Deine Gateways zu Hause haben verschiedene Werbefilter.
  Fragt der Reiter „DNS-Filter“, welcher gilt, wähle dort. Sonst warte ein paar Minuten.
- **Andere Probe läuft:** Beende sie zuerst mit „Passt so“ oder „Jetzt zurückstellen“.
- **Gateway läuft über die Notleitung:** Warte, bis der Hauptanschluss wieder läuft.

#### „„…“ wird gerade aktualisiert“

Ein anderes Gateway im selben Verbund oder Heimnetz bekommt gerade ein Update. Warte, bis es
wieder arbeitet. Meldet es sich nicht mehr, geht es nach 15 Minuten trotzdem weiter.

#### „Netzänderung noch nicht zurückgestellt“

Das Gateway läuft seit über einer Stunde über die Notleitung oder meldet sich nicht mehr.
Öffne die Änderung über das Dashboard. Funktioniert die neue Notleitung, drücke „Passt so“.

#### Claude kann sich nicht über das Internet verbinden

- Ist die halbe Stunde um? Klicke auf der Seite noch einmal auf „Claude verbinden“.
- Steht in Claude eine alte Adresse? Entferne den Connector dort und füge ihn mit der
  angezeigten Adresse neu hinzu.
- Kommt „Diese Anfrage gibt es nicht mehr“? Starte das Verbinden in Claude noch einmal und
  melde dich als die Person an, der die Adresse gehört.

#### „Auf diesem Rechner arbeitet Claude“

Du bestätigst von dem Rechner aus, den du verbinden willst. Öffne GateControl
auf einem anderen Gerät.

#### „Claude arbeitet hier auf dem GateControl-Server selbst“

Claude Code läuft auf demselben Rechner wie GateControl. Dann bestätigst du nur
mit einem anderen Gerät über das VPN, zum Beispiel am Handy: Schalte das VPN ein
und öffne die Mitteilung. Ablehnen und Anhalten gehen überall.

Dasselbe gilt dann, wenn du Claude über das Internet verbinden, den Zugang
verlängern oder mehr erlauben willst. Hast du noch kein anderes Gerät im VPN,
richte unter „Geräte“ eins ein. Entfernst du den Zugang für Claude auf dem
Server, gilt das noch 24 Stunden. Die Seite nennt den Zeitpunkt.

Einzelne Anfragen, die Claude über das Internet stellt, bestätigst du weiter
überall mit deinem Passkey, auch unterwegs ohne VPN. Nimm dafür dein Handy oder
einen anderen Rechner, **nicht den Browser auf dem Server**. GateControl kann
nicht sicher erkennen, ob du gerade dort sitzt, und hält dich davon nicht ab.

**Achtung:** Nimm dort für Claude ein Konto, das nicht root werden und Docker
nicht benutzen darf. Ein Konto mit diesen Rechten kann jede Rückfrage umgehen.

#### Es bleibt bei „Wartet auf Claude Code“

- Hast du den Befehl unter dem Konto ausgeführt, das du eingegeben hast?
- Hast du Claude Code danach neu gestartet?
- Ist der Rechner in GateControl online, und ist sein Agent aktuell?
