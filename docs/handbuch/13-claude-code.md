# 13. Claude Code

[← KI-Assistent](12-ki-assistent.md) · [Inhaltsverzeichnis](README.md)

**Claude Code** ist ein KI-Werkzeug, das auf deinem Rechner arbeitet. Du kannst
ihm erlauben, in GateControl nachzusehen und Änderungen vorzuschlagen. Dann
fragst du es zum Beispiel: „Warum ist das Gateway weg?“ oder sagst: „Schalte die
Vorschau für den Kunden ein.“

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

1. Klicke im Menü auf **„Claude Code“**. Hast du mehrere Linux-Rechner, wähle
   den richtigen aus. Du kommst auch über **Peers / Clients** hin: beim Rechner
   auf „⋯“ und **„Claude Code“**.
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
| Ins Internet öffnen | Webadressen und Hosts anlegen, ändern, ein- und ausschalten, löschen | Fragen, Aus |
| Geräte und Gateways | Namen, Notizen, Tags und Standorte ändern, Gateways prüfen, Geräte ein- und ausschalten | Allein, Fragen, Aus |
| Heimnetz | Sensoren umbenennen, Geräte und Drucker suchen, Zigbee und WLAN messen, Funktionen eines Gateways schalten, Werbefilter, Adressvergabe, Notleitung und WLAN-Wächter einstellen | Allein, Fragen, Aus |
| Server und Schutz | DNS-Server für alle Geräte ändern, auf Probe | Fragen, Aus |

„Allein“ heißt: ohne dich zu fragen. An deinen eigenen Geräten fragt Claude trotzdem.
Es fragt auch immer, bevor es ein Gerät ein- oder ausschaltet, seinen Namen im VPN
ändert oder die Liste der Standorte bearbeitet. Deine eigenen Geräte und den Rechner,
auf dem es arbeitet, kann es gar nicht ausschalten.

Im Heimnetz sucht und misst Claude allein, wenn du es erlaubst. Es fragt immer, bevor es
einen Sensor umbenennt, etwas ein- oder ausschaltet, etwas vergisst oder leert, die
Internetleitung misst oder Zigbee für neue Apps öffnet. Welche Geräte zu Hause sind,
sieht es dabei nicht. Deshalb kann es einzelne Geräte dort noch nicht umbenennen oder
vergessen und keinen WLAN-Alarm als gesehen markieren.

Den Werbefilter zu Hause kann Claude ein- und ausschalten, Ausnahmen und die Regeln für alle
Geräte ändern und Fernseher zu Haushaltsgeräten machen. Dabei fragt es immer, und die Seite
schreibt aus, was danach nicht mehr gesperrt ist. Einen eigenen DNS-Server trägst nur du
selbst ein, in GateControl am Gateway unter „DNS-Filter“.

Auch Adressvergabe, Haus-Ausfallschutz, Notleitung und WLAN-Wächter kann Claude einstellen.
Dabei fragt es ebenfalls immer, und die Seite sagt, welche Geräte danach ohne Adresse oder
ohne Ersatzleitung sind. Den Werbefilter ein- und auszuschalten und die Notleitung zu ändern
gilt zuerst 3 Minuten auf Probe: Drückst du nicht „Passt so“, gilt wieder der alte Stand.

An deinen Webadressen fragt Claude bei jeder Änderung, auch wenn sie nur im VPN
gelten. Stellt es etwas ins Internet, ist das immer eine eigene Anfrage mit einer
Warnung. Ist eine Adresse schon im Internet, warnt die Seite auch, wenn Claude sie nur
woanders hinführt. Adressen, über die du GateControl selbst erreichst, kann es nicht
ändern.
Hattest du Claude schon verbunden, sind die neuen Bereiche **aus**, bis du sie
einschaltest.

Kann Claude nach einem Update in einem Bereich mehr als vorher, fragt es dort
wieder, bis du „Allein“ neu wählst. Ändert es in kurzer Zeit sehr viel, fragt es
bei allem, bis du etwas bestätigst.

### Netzänderung auf Probe

Unter „Server und Schutz“ kann Claude die DNS-Server für alle Geräte ändern. Der Bereich
ist aus, bis du ihn einschaltest.

Lies vor dem Bestätigen die Hinweise auf der Seite. Ein DNS-Server sieht, welche Seiten
deine Geräte aufrufen, und kann falsche Antworten geben. Das merkst du beim Ausprobieren
nicht. Übernommen werden die Server von der GateControl-App auf Handys, Tablets, Fernsehern
und Windows-PCs. Alle anderen Geräte und solche mit eigenen DNS-Servern behalten ihre.

So eine Änderung kann dir den Weg zu GateControl abschneiden. Deshalb gilt sie nach
deiner Bestätigung zuerst **3 Minuten auf Probe**:

1. Probiere aus, ob alles funktioniert, mit einem Gerät mit der GateControl-App, das
   mit dem VPN verbunden ist. Bittet dich die Seite darum, verbinde das VPN einmal neu.
2. Drücke **„Passt so“**. Dann bleibt die Änderung.
3. Drückst du nichts oder kommst du nicht mehr auf die Seite, stellt GateControl den
   alten Stand nach 3 Minuten selbst wieder her. Du musst nichts tun.

Verbundene Geräte holen den alten Stand von selbst, wenn sie GateControl erreichen. Findet
eines keine Seiten mehr, schalte das VPN dort einmal aus und wieder ein.

Lade während der Probe keine WireGuard-Datei und keinen QR-Code: Der neue DNS-Server
bleibt darin dauerhaft stehen.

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
   und melde dich an. Du findest die Anfrage auch auf der Seite „Claude Code“.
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
- Es geht nur über das VPN. Aus dem Internet ist der Zugang nicht erreichbar.
- Nach 600 Abfragen in einer Stunde wartet Claude bis zur nächsten vollen Stunde.

## Fehlersuche

#### „Auf diesem Rechner arbeitet Claude“

Du bestätigst von dem Rechner aus, den du verbinden willst. Öffne GateControl
auf einem anderen Gerät.

#### Es bleibt bei „Wartet auf Claude Code“

- Hast du den Befehl unter dem Konto ausgeführt, das du eingegeben hast?
- Hast du Claude Code danach neu gestartet?
- Ist der Rechner in GateControl online, und ist sein Agent aktuell?
