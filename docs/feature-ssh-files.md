# Dateien in SSH-Sitzungen (Vertrag)

Dateibereich zu den SSH-Geräten von „Fernzugriff“ und zu den Gateways mit Fernwartung: ansehen, hoch- und
herunterladen, neuer Ordner, umbenennen, Papierkorb. Dieses Dokument hält fest, was gelten muss, und wächst mit den
Teilen. **Stand: Server und Seite fertig. Erreichbar erst, wenn das Plugin „Fernzugriff“ ein Ticket mit `files` anfordert.**

## Bausteine

| Datei | Aufgabe | Stand |
|---|---|---|
| `src/services/remote/files/sftp.js` | SFTP Version 3 auf einem beliebigen Kanal | da |
| `src/services/remote/files/open.js` | Öffnen des Kanals: Subsystem `sftp`, als Administrator über `sudo` | da |
| `src/services/remote/files/staged.js` | Gemeinsamer Kern von Upload und Kopie: vorläufiger Name, dann der richtige in einem Schritt | da |
| `src/services/remote/files/copy.js` | Kopieren und Verschieben auf dem Gerät | da |
| `src/services/remote/files/text.js` | Textdateien ganz lesen, Fingerabdruck des Inhalts | da |
| `src/services/remote/files/account.js`, `way.js` | Kanal mit den Rechten eines Kontos, und wer in einem Ordner etwas ändert | Schritt 2 |
| `src/services/remote/files/zip.js` | Ordner und mehrere Dateien als ZIP, beim Herunterladen gepackt | da |
| `src/services/remote/files/find.js` | Suche nach Namen unterhalb eines Ordners | da |
| `src/services/remote/files/rights.js` | Rechte einer Datei oder eines Ordners ansehen und ändern | da |
| `src/services/remote/files/tree.js` | Unfertige Kopien von GateControl entfernen | da |
| `src/services/remote/files/same.js` | Eine Datei öffnen und prüfen, dass sie die am Pfad ist | da |
| `src/services/remote/files/tries.js` | Versuche mit dem sudo-Passwort begrenzen | da |
| `src/services/remote/files/paths.js`, `folder.js` | Pfade und Namen prüfen, Ordner lesen, anlegen, umbenennen | da |
| `src/services/remote/files/tree.js` | Einen Ordner mit Inhalt entfernen, nur im verschlossenen Ordner | da |
| `src/services/remote/files/trash.js`, `mounts.js` | Papierkorb, endgültig löschen, Schutz für Eingehängtes | da |
| `src/services/remote/files/transfer.js`, `parts.js`, `move.js` | Hochladen in Stücken, Herunterladen, Umbenennen ohne Überschreiben | da |
| `src/services/remote/files/cwd.js` | Ordner, in dem die Person gerade arbeitet (tmux) | da |
| `src/services/remote/files/workspace.js` | ein offener Dateibereich: Verbindung, Vorgänge, Protokoll, `close(grund)` | da |
| `src/routes/remoteFiles.js` | Anfragen der Seite, unter `/remote/session/<ref>/files/` | da |
| `src/routes/api/client/remoteFiles.js` | dieselben Anfragen aus den Apps, unter `/api/v1/client/remote/files/` | da |
| `public/js/remote-files*.js`, `remote-files.njk`, `partials/remote-files-texts.njk` | die Seite, allein und neben dem Terminal | da |
| `src/services/remote/files/areas.js`, `sessions.js` | Dateibereich hinter einem Ticket, Grenzen, Protokoll | da |
| Recht, Hauptschalter, Knöpfe | Plugin „Fernzugriff“ | folgt |
| `src/services/gatewaySsh/access.js`, `hostFiles.js` | Dateien auf Gateways | da |

## Regeln

1. **Aus nach dem Update.** Hauptschalter und das Recht „Dateien“ (aus, nur lesen, lesen und ändern) sind getrennt vom
   Terminal und gelten auch für Administratoren. „Darf sudo in Dateien“ ist ein weiteres eigenes Recht.
2. **Entzug wirkt sofort.** Schalter aus, Recht weg, Person gesperrt, Gerät aus: `Sftp.close()` bricht jede laufende
   Übertragung ab. Die Ticketart nutzt dafür denselben Weg wie die übrigen Sitzungen.
3. **Nichts bleibt auf dem GateControl-Server.** Inhalte werden durchgereicht, nie zwischengespeichert, nie protokolliert.
4. **Protokoll** mit Person, Gerät, Aktion, Pfad, Größe und „als root“, wenn es so war. Der KI-Assistent bekommt weder
   Dateien noch diese Einträge.
5. **Keine gesperrten Orte** (Entscheidung des Nutzers), auch `.ssh` nicht. Keine Bestätigung bei jedem Öffnen. „Vor
   jeder Sitzung bestätigen“ am Gerät und die Bestätigung der Gateways gelten weiter.
6. **sudo-Passwort**: nur im Speicher, bis der Kanal steht. Nie gespeichert, protokolliert, in einer Befehlszeile oder
   Fehlermeldung. Neu für jede Verbindung.
7. **Papierkorb** 30 Tage. Ersetzen und Löschen gehen über ihn, endgültig nur auf ausdrücklichen Wunsch.
8. Der Text einer Fehlermeldung des Geräts (`err.detail`) ist fremder Text: nicht ins Log, nicht ungeprüft anzeigen.

## Warum ein eigener SFTP-Client

„Als Administrator“ braucht SFTP auf dem Kanal eines **Befehls** (`sudo … sftp-server`). `client.sftp()` von ssh2 kann nur
das Subsystem ansprechen. Drei Wege standen zur Wahl:

| Weg | Dafür | Dagegen |
|---|---|---|
| Interne Klasse `ssh2/lib/protocol/SFTP.js` mit nachgebautem Protokoll-Objekt | im Versuch gelaufen, wenig Code | nicht zugesagt, kann mit jeder Fassung brechen; bringt die Fallen unten mit |
| Zweite ssh2-Verbindung im selben Prozess, deren Server auf den Befehlskanal weiterleitet | nur öffentliche Aufrufe | doppelt verschlüsselt, viel Umweg, dieselben Fallen |
| **Eigener Client** auf öffentlichen Kanälen (`client.subsys`, `client.exec`) | keine internen Teile, ein Weg für Konto und root, Fallen behoben | eigener Protokollcode, den wir pflegen und prüfen müssen |

Gewählt ist der eigene Client. SFTP 3 ist klein und seit Jahren unverändert, und gebraucht wird nur ein Teil davon. Im
Versuch gefundene Fallen von ssh2, die er vermeidet:

- Volle Platte: Der Schreibstrom endet mit `close` ohne Fehler, die Datei ist abgeschnitten.
- Neue Dateien ohne Angabe bekommen 0666, sind also für alle schreibbar. Hier ist der Modus Pflicht.
- Trennen der Verbindung lässt einen Upload hängen, dessen Quelle gerade nichts liefert.
- Namen, die kein UTF-8 sind, lassen sich nicht öffnen. Hier bleiben die rohen Bytes erhalten (`raw`).
- Lesen und Schreiben in nur einem Block zur Zeit ist auf langen Leitungen langsam. Hier laufen 16 zugleich.

ssh2 ist trotzdem **genau festgelegt** (`2.0.0`), weil Anmeldung und Kanäle daran hängen. Vor dem Anheben müssen
`tests/remote_files_sftp.test.js`, `tests/remote_ssh_kex.test.js` und die Tests des Terminals grün sein.

## Der Client (`sftp.js`)

`Sftp.open(stream, { timeoutMs, head })` → Client. `head`: Bytes, die schon gelesen wurden. Gesprochen wird genau
Version 3; antwortet ein Server mit einer anderen, endet der Client. Alle Fehler sind `SftpError` mit `code`: `eof`,
`not_found`, `denied`, `failure`, `unsupported`, `closed`, `timeout`, `protocol`, `invalid`, `short`, `source` oder der
Grund aus `close(grund)`.

- Pfade als Text oder `Buffer`, höchstens 4096 Bytes, ohne NUL. Inhalte als `Buffer` oder `Uint8Array`, sonst `invalid`.
- `openFile(pfad, 'create', modus)` legt nur neu an und folgt keinem Link.
- Besitzer und Rechte einer offenen Datei über `fsetstat(handle)`, nicht über den Pfad.
- `list` folgt keinem Link. `more` heißt: mehr als 20.000 Einträge oder 16 MiB Namen.
- Eine Größe ab 2^53 ist `null` (unbekannt). Nur diese Datei ist betroffen, nicht ihr Ordner.

**Was der Aufrufer beachten muss**

1. **Weiterladen nach einem Fehler:** `writeAll` nennt in `err.confirmed` das Ende des lückenlos bestätigten Teils. Nur
   dort (oder davor) darf es weitergehen. Die Größe der Datei auf dem Gerät taugt dafür nicht: Spätere Blöcke können
   schon geschrieben sein, während davor einer fehlt.
2. **Ganze Dateien mit `whole(handle)` lesen**, nicht mit `contents`. `whole` vergleicht mit der Größe aus `fstat` und
   endet mit `short`, wenn weniger ankam. Bei Größe 0 (`/proc`) oder unbekannter Größe gibt es nichts zu vergleichen.
   `short` kommt erst **nach** den Daten, die schon ausgeliefert sind. Beim Herunterladen muss die Antwort dann
   abgebrochen werden (Verbindung zerstören). Endet sie normal, hält der Browser die Datei für vollständig.
3. **Schreiben kürzt nie.** Wird eine Datei an Ort und Stelle durch kürzeren Inhalt ersetzt, bleibt ihr altes Ende
   stehen. Deshalb immer eine neue Datei schreiben und tauschen.
4. **`rename` „ersetzt nie“ ist eine Zusage des Servers, nicht des Clients.** OpenSSH hält sie, andere vielleicht nicht.
   Vorher mit `lstat` nachsehen und das Ergebnis prüfen, wo es darauf ankommt. `replace` ersetzt ausdrücklich.
5. **Namen sind fremder Text.** Zeilenumbrüche, Steuerzeichen und Zeichen, die die Schreibrichtung drehen, sind erlaubt.
   Oberfläche und Protokoll zeigen sie ersetzt oder maskiert, nie roh, und nie als HTML. Geöffnet wird über `raw`.
6. Ein Fehler der Quelle oder von `onProgress` kommt als `source`, der ursprüngliche in `err.cause`.
   Ausnahme: Ist die Quelle selbst ein `Sftp` (Kopieren von Gerät zu Gerät), kommt ihr Fehler mit seinem eigenen Code
   an und sieht aus wie einer des Ziels. Wer so kopiert, muss die Fehler der Quelle vorher selbst kennzeichnen.

**Die Gegenseite gilt als nicht vertrauenswürdig.** Paket höchstens 256 KiB + 1 KiB. Jedes Feld nur innerhalb seines
Pakets, hinter dem letzten darf nichts stehen (Ausnahme: Antworten auf Erweiterungen, daraus wird nichts behalten).
Anzahlen werden gegen die vorhandenen Bytes geprüft. Eine Anfrage gilt erst als beantwortet, wenn die Antwort ganz
gelesen ist. Namen in Ordnern höchstens 1024 Bytes und ohne `/`. Kleine Stücke werden kopiert, damit sie keine großen
Puffer festhalten. Jeder Verstoß beendet den Client mit `protocol` und lehnt alle offenen Anfragen ab.

**Zeitgrenzen:** Solange Anfragen offen sind, muss alle 60 Sekunden eine beantwortet werden. Eine langsame, aber stetige
Leitung läuft also nicht ab. Eine einzelne Anfrage darf höchstens zehnmal so lange dauern, ein Ordner höchstens zwei
Minuten. Höchstens 64 Anfragen sind zugleich offen.

**Nicht zu erkennen:** Ändert ein lügendes Gerät den Inhalt einer Datei, sieht SFTP das nicht. Gegen Fehler auf der
Leitung schützt SSH.

## Öffnen (`open.js`)

`openPlain(client)` nimmt das Subsystem. Stört eine Begrüßung in einer Startdatei des Kontos, wird es einmal über einen
Befehl mit Marke wiederholt. Ist SFTP am Gerät abgeschaltet (`no_sftp`), bleibt es dabei: kein anderer Weg hinein.

`openRoot(client, { password })` startet `env LC_ALL=C SUDO_PROMPT=<Marke> sudo -k -S -- /bin/sh -c '…'`, ohne Passwort
`sudo -k -n -- …`:

- Der Befehl ist fester Text plus eine Zufallsmarke. Nichts von einer Person oder einem Gerät steht darin.
- **Die Marke steht im Befehl nie so, wie sudo sie ausgibt** (`%%` statt `%`). Zeigt ein Gerät den Befehl auf der
  Fehlerausgabe (`set -x`, ein protokollierender `ForceCommand`), ist das keine Frage. Die Schreibweise des Befehls gilt nur in
  der Form `[sudo: <Marke>] …Password:`, so fragt sudo-rs bis 0.2.8.
- **`SUDO_PROMPT`, nicht `-p`:** Mit `-p` setzt das klassische sudo die Marke an die Stelle **jeder** Frage, auch der nach einem
  Code. Das Passwort ginge dann auf eine Code-Frage hinaus.
- Das Passwort geht erst über den Kanal, wenn sudo mit genau dieser Marke fragt und dahinter nichts mehr kommt, bei
  sudo-rs nur `] …Password:`. Fragt sudo nicht, wird es nie gesendet und kann nicht im SFTP-Strom landen.
- Eine zweite Frage beendet den Versuch: nach einem Passwort heißt „falsch“, nach etwas anderem `second_factor`. Auch
  eine Frage ohne unsere Marke (eine Zeile ohne Ende, dann 4 Sekunden Ruhe) ist `second_factor`.
- Ohne Passwort fragt sudo gar nicht erst (`-n`). Eine Frage, die abgebrochen wird, startet auf dem Gerät eine Anmeldung und
  kann dort als Fehlversuch zählen.
- `-k`: Es wird keine gemerkte sudo-Anmeldung benutzt oder hinterlassen.
- Den Pfad des `sftp-server` sucht das Skript in einer festen Liste (`SERVER_PATHS`).
- Der Text von sudo verlässt die Funktion nicht, nach außen geht nur ein Code (Liste im Kopf von `openRoot`). Was nicht
  verstanden wird, endet als `sudo_failed`.
- **`err.sent`**: Das Passwort war schon geschrieben, als es scheiterte. Dann kann das Gerät gezählt haben.

**Zwei sudo, gemessen** (1.9.15; sudo-rs 0.2.2, 0.2.8, 0.2.13, 0.2.16; Ubuntu nimmt seit 25.10 sudo-rs):

| | sudo | sudo-rs |
|---|---|---|
| Frage mit `SUDO_PROMPT` | nur die Marke, nur anstelle von „Password:“ | `[sudo: Marke] Password: `, vor jeder verdeckten Frage, auch vor der nach einem Code |
| Frage mit `-p` | nur die Marke, anstelle **jeder** Frage | wie oben |
| `%%` | `%` | `%`, mit `SUDO_PROMPT` erst nach 0.2.8 |
| Konto darf nicht, oder nur einzelne Befehle | fragt erst, dann zwei verschiedene Sätze | fragt nicht, ein Satz für beides (→ `no_sudo`) |
| falsches Passwort | fragt noch einmal | fragt noch einmal, oder endet mit „PAM error“ |
| `-n` | keine Anmeldung | bis 0.2.8 zählt sie als Fehlversuch |
| `requiretty`, `insults` | ja | unbekannt |

sudo-rs 0.2.2 fragt mit eigenem Text und endet als `sudo_failed`, ohne dass etwas gesendet wird. Die abgebrochene Frage zählt
dort trotzdem als Fehlversuch, `tries.js` sieht das nicht. **Grenze:** Steht in den sudoers
`passprompt_override`, setzt auch das klassische sudo die Marke vor jede Frage. Das ist nicht zu unterscheiden, das Passwort
geht dann auch auf eine Code-Frage hinaus.

**Ein falsches Passwort zählt am Gerät doppelt.** sudo fragt danach noch einmal, und auch die abgebrochene zweite Frage ist
für `pam_faillock` ein Fehlversuch (gemessen, mit offener wie mit geschlossener Eingabe). Das lässt sich ohne Rechte auf dem
Gerät nicht verhindern. Bei einer Sperre nach dreien sperrt also der zweite falsche Versuch das Konto. Deshalb muss die Seite
nach dem ersten davor warnen. Ein gesperrtes Konto meldet sich meist nicht als solches, sondern wie ein falsches Passwort.
Erkennbar ist es nur, wenn das Gerät es schreibt oder ablehnt, ohne zu fragen (`account_locked`).

`checkRoot(client, { password })` startet sudo genauso, danach aber nichts. „Schlüssel einrichten“ (`keySetup.js`) fragt damit, ob das
Konto darf, und zählt falsche Passwörter in derselben Liste.

`tries.js`: zwei falsche Passwörter, dann 15 Minuten Pause, je Person und Gerät und zusätzlich je Konto auf dem Gerät, egal wer es
versucht (`account`: Host-Schlüssel und Benutzername). Der Aufrufer nimmt mit `take()` einen Versuch und meldet `right()`.
**`giveBack()` nur, wenn `err.sent` fehlt.** Ist die Liste voll, wird abgelehnt, nie jemand vergessen.

**Pflichten des Aufrufers:**

1. Nach `password_needed` die Person fragen und nicht noch einmal ohne Passwort versuchen: sudo-rs bis 0.2.8 zählt schon das
   als Fehlversuch.
2. **Vor** `take()` prüfen, dass es das Ziel gibt und die Person es darf. Sonst füllt jemand die Liste mit erfundenen Zielen.
3. Nach dem ersten falschen Passwort davor warnen, dass das Gerät das Konto beim nächsten sperren kann.

**Grenze:** Wer das Konto auf dem Gerät schon beherrscht, kann dort ein falsches `sudo` unterschieben und das Passwort
mitlesen. Das gilt im Terminal genauso.

## Papierkorb (`trash.js`)

Auf dem Gerät, in der Form von freedesktop.org: `~/.local/share/Trash`, auf anderen Dateisystemen `.Trash-<uid>` an
deren Wurzel. Löschen ist ein Umbenennen, Besitzer und Rechte bleiben. Geht das nicht (`no_trash`), fragt die Seite, ob
endgültig gelöscht werden soll.

- Ein Papierkorb wird nur benutzt, wenn er wirklich dem Konto gehört und für alle anderen geschlossen ist. Sonst könnte
  jemand `/tmp/.Trash-0` vorbereiten und root eine Datei an einen Ort seiner Wahl „zurückholen“ lassen. Auch jeder Ordner
  darüber muss root oder dem Konto gehören und darf für andere nicht beschreibbar sein (außer mit Sticky-Bit wie `/tmp`), sonst
  könnte jemand den Papierkorb austauschen. Gehört ein Laufwerk einem normalen Konto, hat root dort also keinen Papierkorb
  und kann dort nichts löschen; das Konto selbst kann es.
- **Eingehängtes bleibt** (`mounts.js`): Vor dem Verschieben und noch einmal vor dem Löschen wird `/proc/self/mountinfo` gelesen.
  Ist am Pfad oder darunter ein Laufwerk oder eine zweite Sicht (bind mount) eingehängt, kommt `mounted`. Nennt das Gerät seine
  Einhängepunkte nicht, wird jeder Ordner vor dem Betreten einmal hin und zurück umbenannt; an einem Einhängepunkt scheitert
  das. Dann merkt man es erst unterwegs, das Laufwerk bleibt aber heil.
- **Namen im Papierkorb werden nie wieder benutzt** (Zeit und Zufall). Die Kennung eines Eintrags enthält dazu einen Fingerabdruck
  seiner Info-Datei, der direkt vor dem Löschen und Zurückholen erneut geprüft wird. Eine alte Liste löscht nichts Neues.
- Zurückgeholt wird nur in den echten Ordner von damals. Ist er heute ein Link, kommt `moved`.
- Kein Papierkorb möglich, zum Beispiel auf einem gemeinsamen Laufwerk mit Schreibrecht für eine Gruppe: Die Seite sagt vor dem Löschen, dass es
  endgültig ist (`has_bin`). Ersetzen geht dort nicht und wird vor dem ersten Byte abgelehnt.
- Als root wird endgültig nur über den Papierkorb gelöscht. In Ordnern, die andere ändern dürfen, bleibt der Eintrag dort (siehe „Fallen anderer
  Konten“). Jeder Ordner darin wird erst übernommen (root, 0700), dann
  betreten. Ein neuer Ordner für jemand anderen entsteht im Papierkorb und wird fertig an seinen Platz geschoben.
- Nach 30 Tagen verschwinden nur Einträge, die GateControl selbst hineingelegt hat, und nur beim Öffnen von „Dateien“. Die Zeit in
  der Info-Datei **und** deren Änderungszeit auf dem Gerät müssen älter sein. Gehen die Uhren von Gerät und GateControl mehr
  als eine Stunde auseinander, verschwindet nichts. Ein Eintrag, der sich nicht löschen lässt, hält die anderen nicht auf.
- `/` geht nie. Systemordner (`paths.js`, dazu alles direkt in `/etc`, `/usr`, `/lib*` samt den Ordnern der Architektur, `/boot`, `/boot/firmware`, `/boot/efi`,
  `/var/lib`, `/home`, und jeder Ordner `.ssh`) melden `system`,
  bis der Aufrufer es mit `system: true` erlaubt: nur einzeln und mit eingetipptem Namen. Das ist nur eine Rückfrage beim Löschen und
  Umbenennen, keine Sperre: Ansehen, Ersetzen und der Inhalt von `.ssh` sind frei. Das gilt auch über Links und über eine
  zweite Sicht auf dasselbe Dateisystem. Auf dem Gateway kommen dessen eigene Ordner dazu (`new Trash(…, { system: [...] })`).

## Übertragung (`transfer.js`, `workspace.js`)

- Hochladen in Stücken von höchstens 8 MiB (die Seite beginnt mit 1 MiB und passt sich der Leitung an), der Reihe nach, in eine eigene Datei `.gc-<id>.part` (0600). Erst wenn
  jedes Byte da ist, bekommt sie Rechte und Namen. Ein abgerissenes Stück wird ganz wiederholt, auch auf einer neuen
  Verbindung. Reste verschwinden nach einem Tag, wenn jemand mit „Lesen und ändern“ den Ordner oder die Dateien des Geräts öffnet.
  Ein laufender Upload gilt nie als Rest, auch wenn die Uhr des Geräts falsch geht.
- Abbrechen beendet das laufende Stück, wartet auf das, was gerade geschrieben wird, und entfernt dann die Teil-Datei. Geht das nicht, sagt die
  Antwort es. Ein Upload, der gerade fertiggestellt wird, lässt sich nicht mehr abbrechen (`busy`).
  Kommt die Anfrage nicht an (kein Empfang), schickt die Seite sie einige Minuten lang erneut. Ließ sich die Teil-Datei nicht entfernen oder
  wurde die Seite geschlossen oder nicht mehr benutzt, räumt der Server sie beim Schließen des Bereichs weg. Nur nach einem Entzug oder Abriss bleibt sie höchstens einen Tag.
- **Ersetzen bleibt ganz oder gar nicht.** Zwischen „alte Datei in den Papierkorb“ und „neue bekommt ihren Namen“ gibt es die Datei kurz
  nicht. Endet der Bereich oder root genau dann („Beenden“, Neuladen, Entzug, Abmeldung, Leerlauf), beginnt nichts Neues mehr, dieser
  Schritt läuft aber noch höchstens 3 Sekunden (`limits.grace`) zu Ende. Danach schließt die Verbindung in jedem Fall. Schleifen
  (Papierkorb leeren, Ordner endgültig löschen, Ordner anlegen) prüfen vor jedem Eintrag, ob der Zugang noch gilt, und nutzen diese Zeit nicht.
- Reißt die Verbindung in dieser Lücke ab und wird der Upload nicht fortgesetzt (abgebrochen, 30 Minuten liegen geblieben, Bereich
  beendet), kommt die alte Datei aus dem Papierkorb zurück, sobald es wieder eine Verbindung gibt (Protokoll `restore`). Bei root beim
  nächsten „Als Administrator öffnen“ desselben Bereichs. Geht das nicht, steht `replace_broken` im Protokoll, mit `path` und `in_bin`
  (wo die alte Datei liegt). Hat inzwischen jemand anderes eine neue Datei angelegt, bleibt diese, und
  die Zeile nennt ebenfalls den Ort. Wer hier selbst eine neue Datei an diese Stelle bringt, sie löscht oder umbenennt, bekommt die alte
  nicht mehr zurückgelegt. Jede Zeile kommt einmal, und nur wenn die alte Datei wirklich im Papierkorb liegt.
  Bricht die Verbindung genau beim Verschieben ab, trägt die Zeile `unclear`. Endet der Bereich beim Zurücklegen, wartet er darauf.
- Die Teil-Datei liegt neben dem Ziel, wenn dort niemand sonst schreiben darf, sonst (und als root immer) im geschlossenen Papierkorb. Neben
  dem Ziel könnte sonst jemand beim Neuverbinden einen Link an ihre Stelle setzen, und GateControl schriebe in eine andere Datei. Gibt es
  dort keinen Papierkorb, liegt sie neben dem Ziel, und der Upload beginnt nach einem Abbruch von vorn.
- Ein vorhandener Name wird nie still überschrieben: fragen, „Name (2)“ oder ersetzen (die alte Datei in den Papierkorb).
- Beim Ersetzen bleiben Besitzer und Rechte, auch nach einem Abbruch mittendrin. setuid und setgid fallen immer weg. **ACLs
  gehen verloren**, und ein zweiter Name derselben Datei (Hardlink) zeigt weiter den alten Inhalt: SFTP kennt beides nicht.
- Vor jedem Umbenennen wird nachgesehen, ob der Name frei ist, danach, ob es geklappt hat (`move.js`). Auf FAT und exFAT könnte
  Umbenennen sonst überschreiben. Ein kleiner Zeitraum dazwischen bleibt dort.
- Herunterladen immer als Anhang unbekannten Typs in einer Sandbox, nie als Seite. Endet die Datei zu früh, wird die
  Verbindung zerstört, damit der Browser sie nicht für vollständig hält.
  Mit dem letzten angekündigten Byte ist die Antwort zu Ende, nicht erst, wenn das Gerät die Datei geschlossen hat: Auf derselben Verbindung kann schon
  die nächste Anfrage liegen, und „Beenden“ genau dann darf sie nicht mit abreißen (`pour`).
- **Entzug:** `close()` zerstört auch die Antwort an den Browser und gibt den Platz sofort frei, ob der Browser weiterliest oder nicht.
  Was schon in den Puffern des Netzes liegt, kommt noch an.
- Grenzen: 10 GiB je Datei, 16 MiB bleiben auf dem Gerät frei, 2 Übertragungen zugleich je Person, 50 begonnene Uploads (nach 30 Minuten ohne Fortgang machen sie Platz), 4 Anfragen zugleich je Bereich (20 weitere warten), 1000 Einträge je Anfrage.
- Viele Einträge auf einmal: 16 zugleich, nach 10 Sekunden nimmt eine Anfrage keine neuen mehr an und gibt den Rest zurück (`rest`). Die Seite
  schickt ihn weiter und zeigt den Fortschritt. Reißt es ab, sagt die Antwort, was bis dahin geschehen ist (`error`).
- Namen zeigt `show()`, auch als Name beim Speichern: Unsichtbares und Zeichen, die die Schreibrichtung drehen, werden zu „�“. Nur was ein
  Emoji zusammenhält, bleibt. Die Seite setzt Namen nur als Text. Geöffnet wird über die rohen Bytes (base64url).
- Werte in einem `<script>`-Block einer Vorlage gehen immer durch den Filter `json` (`src/utils/scriptJson.js`).

**Grenze:** SFTP kennt nur Pfade. Wem ein Ordner gehört, der kann ihn zwischen zwei Anfragen gegen einen Link tauschen. Was root
genau dann dort ablegt, zurückholt oder löscht, kann an anderer Stelle landen oder von dort kommen. Beim Leeren des Papierkorbs, beim
Weitergeben neuer Ordner und beim Schreiben verhindert das der geschlossene Papierkorb. Beim Herunterladen gilt dasselbe zwischen
dem Nachsehen und dem Öffnen: Es kann eine andere Datei kommen, oder bei einer Pipe hängt die Verbindung bis zur Zeitgrenze.

## Ticket (`areas.js`, gc.remote Version 15)

Das Plugin entscheidet vor jedem Ticket über Hauptschalter und Rechte. Der Kern hält das Ticket daran fest:

- `files: { mode: 'view' | 'control', sudo }` steht im Ticket und lässt sich vom Browser nicht ändern. Allein mit
  `engine: 'files'` oder neben einem Terminal mit `engine: 'term'`. Ohne `files` gibt es keinen Bereich.
- Vor **jeder Anfrage** und vor und nach **jeder Verbindung** wird das Ticket neu geprüft (`sessions.admitFiles`: noch da, Person
  aktiv, Plugin läuft, höchstens 8 Stunden). Sonst kommt `ended`, für Fremde und Unbekanntes genauso.
- Der Bereich meldet sich mit `sessions.opened({ close })` an. Abmelden, gesperrtes Konto, entzogenes Recht: `close` bricht
  laufende Übertragungen sofort ab (`Workspace.signal`), auch wenn der Browser langsam ist. `gc.remote.end({ files: true })`
  beendet nur die Dateien und lässt ein Terminal daneben offen.
- Der Host-Schlüssel muss schon bestätigt sein, sonst wird kein Passwort gesendet.
- **Eigene Grenzen** (`GC_REMOTE_FILES_MAX` 50, `_MAX_PER_TARGET` 8, `_MAX_PER_USER` 4): Dateibereiche nehmen keinem Terminal
  den Platz und umgekehrt. Nach `GC_REMOTE_FILES_IDLE_MIN` (30) Minuten ohne Benutzung schließt der Bereich, mit laufender
  Übertragung nicht. Die Seite öffnet ihn bei Bedarf neu, „Als Administrator“ ist dann vorbei. Schließt die Seite, endet er gleich.
- **Protokoll:** je Aktion ein Eintrag `remote_file_<aktion>` mit Person, Gerät, Aktion, Pfad (Steuerzeichen ersetzt), Größe und
  `as: root`. Nur im Protokoll (`logOnly`): keine Webhooks, Mails oder Mitteilungen. Der KI-Assistent liest diese Einträge nicht, das
  Plugin auch nicht. Sie werden wie alle Einträge nach der eingestellten Zeit gelöscht.
- Adressen enthalten keine Pfade. Ein Download bekommt vorher eine Nummer, die einmal und eine Minute gilt.

## In den Apps (`routes/api/client/remoteFiles.js`, gc.remote Version 16)

`POST /api/v1/client/remote/files/do`, `PUT …/upload/<id>?at=`, `GET …/download/<nummer>`: dieselben Aktionen, Antworten und Fehlercodes wie
auf der Seite, denn dahinter stehen dieselben `handlers()`. Alle Regeln dieses Dokuments gelten unverändert.

- **Der `ref` steht im Kopffeld `X-GC-Remote-Ref`,** nie in einer Adresse. Server und Caddy ersetzen ihn in ihren Protokollen.
- **Das Ticket gehört von Anfang an einer App.** Das Plugin nennt sie beim Anlegen (`device`). Kein Browser und kein anderes Gerät kann es öffnen,
  auch nicht vor der ersten Anfrage. Umgekehrt rührt dieser Weg kein Ticket an, das für einen Browser gemacht wurde: Es bleibt für seine Seite
  benutzbar. Beides heißt `ended`, wie alles Unbekannte.
- **Nur mit App-Token** (`requireClientToken`: Scope, Bindung an den Rechner), nie auf einem Haushaltsgerät. Eine Browser-Anmeldung ist hier keine
  (`token_required`), auch wenn ein Token dabei ist. Deshalb braucht es keinen CSRF-Schutz: Was ein Browser von selbst mitschickt, öffnet nichts.
- **Ende sofort,** mit laufenden Übertragungen und auch bei noch nicht geöffneten Tickets: Zugang der App widerrufen, Besitzer, Rechte oder
  Rolle (Haushaltsgerät) des Zugangs geändert, ihr Gerät im VPN
  ausgeschaltet oder gelöscht, Konto gesperrt, dazu alles, was ein Ticket sonst beendet. Vor jeder Anfrage wird nachgesehen, ob das Gerät noch an
  ist und nicht abgelaufen. Läuft es ab, während eine Übertragung läuft, endet sie nach höchstens 30 Sekunden (`revoke.check`). Abmelden im
  Browser beendet nichts in der App.
- **Neben einem Terminal** gilt ein `ref` für beides (`term-token` und Dateien).
- **Eigene Grenze:** 6000 Anfragen je Minute und App-Zugang (`remoteFilesAppLimiter`), neben der allgemeinen der Apps. Die Grenzen für offene Bereiche
  und Übertragungen gelten je Person, Browser und Apps zusammen.
- **Ungeöffnete Tickets:** höchstens 20 je Person, Terminals und Bildschirme mitgezählt (`limit`). Jedes verfällt nach seiner Zeit zum Öffnen (Dateien und
  Terminals des Plugins: zwei Minuten).
- **Tickets überhaupt:** höchstens 60 je Person, geöffnete mitgezählt. Beim nächsten geht das, das am längsten nicht benutzt wurde. Nie eines, durch das
  gerade etwas läuft, nie ein geteilter Bildschirm und nie eines, das in den letzten zwei Minuten benutzt wurde (Netzwechsel, Neuladen): Dann heißt es
  `limit`. Von den 500 Plätzen für alle sind 20 für Administratoren; was sie davon
  belegen, nimmt den anderen nichts weg.
  Sind alle vergeben, geht nach derselben Regel eines der Person mit den meisten, wenn sie mindestens doppelt so viele hat wie der Durchschnitt.
  **Bekannte Grenze:** Füllen mehrere Personen den Vorrat gleichmäßig (mindestens acht mit je 60), heißt es für die nächste `limit`, bis Tickets
  verfallen oder enden. Den Administratoren bleiben auch dann ihre 20.
- **`bye`** (Reiter oder Fenster zu) gibt das Ticket einer App frei, die nur Dateien offen hatte, sobald kein Download mehr läuft. Neu öffnen heißt neues
  Ticket. Im Browser bleibt es zwei Minuten, denn beim Neuladen schickt die Seite ebenfalls `bye`. Neben einem Terminal bleibt es immer.
- **Protokoll** wie sonst, mit `via: app`.
- **Gateways nicht:** Ihre Tickets gehören dem Kern und gehen nie an eine App (`claimApp`).

## Als Administrator (`workspace.js RootArea`)

Ein zweiter Kanal über `sudo` auf derselben Verbindung, mit eigenem Papierkorb und eigenen Uploads. Nur wer das Recht
dazu hat (`sudo`), sieht den Knopf. Ist das Konto schon root, gibt es ihn nicht.

- **Jede Anfrage sagt selbst, als wer** (`as: 'root'`). Gibt es den Kanal nicht mehr, kommt `root_over`. Nichts, was für
  root gemeint war, geschieht still als Konto, und umgekehrt.
- Er endet mit „Beenden“, mit der Verbindung, mit dem Bereich und wenn die Seite neu geladen wird. Danach ist das Passwort
  neu nötig. Nicht fertige Uploads von root werden beim Beenden entfernt.
- Das Passwort steht nur im Rumpf von `root_on`, wird vor jeder Prüfung herausgenommen und nirgends behalten. Wer die Route einhängt, darf
  Anfragerümpfe nicht protokollieren.
- Gezählt wird jeder Versuch, dessen Passwort gesendet wurde (`err.sent`), auch ein Abbruch danach. Nach dem ersten falschen
  warnt die Seite, dass das Gerät das Konto beim nächsten sperren kann.
- **Besitzer:** Neue Ordner bekommen den Besitzer des Ordners, in dem sie liegen. Bei Uploads in fremde Ordner fragt die
  Seite (Besitzer des Ordners, root, das Konto). Der Browser schickt nur diese Wahl, nie eine Nummer. Eine ersetzte Datei
  behält Besitzer und Rechte.
- Namen der Besitzer kommen aus `/etc/passwd` des Geräts und dienen nur der Anzeige.
- **Die Seite hält Rolle und Ordner am Vorgang fest** (`here()`): vom Klick oder von der Frage bis zum Ende, auch über viele Teilstücke.
  Ohne diese Angabe lässt sich keine Anfrage bauen. Wechselt die Rolle, schließen sich offene Fragen. Während ein Vorgang läuft, wird
  niemand Administrator. „Beenden“ fragt dann nach („Trotzdem beenden“), damit ein hängender Vorgang niemanden als Administrator festhält;
  auf dem Server wartet „Beenden“ nicht in der Schlange. Was von einem beendeten root übrig ist, läuft unter dem nächsten nicht weiter.
- Beginnt die Seite neu oder kehrt sie zum Konto zurück, während root erst entsteht, wird es verworfen und sein Kanal geschlossen.
- Neue Unterordner bekommen bei „Besitzer des Ordners“ den Besitzer des Ordners, in dem sie wirklich entstehen.
- Protokoll: `sudo_on`, `sudo_refused`, genau ein `sudo_off` mit `reason` (`finished`, `page`, `closed` oder der Grund, aus dem der Zugang
  endete), und `as: root` an jeder Aktion.

## Kopieren und Verschieben (`copy.js`)

Auf dem Gerät läuft dafür kein Befehl, ein Name kann also nie als Befehl gelesen werden.

- **Erst fertig, dann sichtbar:** Jeder Eintrag, auch ein ganzer Ordner, entsteht als `.gc-<id>.part` (0700) im eigenen, verschlossenen
  Papierkorb und bekommt seinen Namen in einem Schritt (`staged.js`). Gibt es dort keinen Papierkorb, entsteht er am Ziel, wenn dort niemand
  sonst schreiben darf, sonst gar nicht (`no_place`). Geht etwas schief, bleibt von diesem Eintrag nichts übrig, die anderen laufen weiter.
- **Nie überschreiben:** Ist der Name vergeben, fragt die Seite: beide behalten, ersetzen (das Alte kommt in den Papierkorb, auch ein ganzer
  Ordner), überspringen. Neben sich selbst bekommt eine Kopie immer eine Nummer.
- **Links** werden als Link kopiert, nie verfolgt. Sockets, Pipes und Geräte lassen den Eintrag scheitern (`not_file`).
- **Rechte** bleiben, ohne setuid und setgid. Als root bleibt auch der Besitzer: Eine Kopie kann niemand lesen, der das Original nicht lesen
  konnte. Zugriffslisten (ACL) und Zeitstempel werden nicht übernommen.
- **Verschieben** ist innerhalb eines Dateisystems ein Umbenennen. Auf ein anderes ist es eine Kopie, und das Original kommt danach in den
  Papierkorb. Gibt es dort keinen, bleibt es liegen, und die Seite sagt es (`kept`). Für Systemordner und Eingehängtes gilt dasselbe wie beim
  Löschen und Umbenennen.
- **Weg der Daten:** `copy-data` von OpenSSH ab 9.0 kopiert auf dem Gerät selbst. Kann es das nicht, liest und schreibt GateControl.
- **Takt:** Eine Aufgabe (`paste`) arbeitet nur, solange die Seite nachfragt (`paste_go`, je höchstens 1,5 Sekunden). Fragt zwei Minuten niemand,
  endet der Zugang oder root, hört sie auf und räumt weg, was nicht fertig ist. Sie zählt als eine Übertragung der Person.
- **Grenzen:** 1000 Einträge je Aufgabe, 50.000 Dateien und Ordner je Eintrag, 4 offene Aufgaben je Bereich, davon 2 zugleich an der Arbeit, der Platz wird vorher geprüft. Wird eine
  Datei beim Kopieren kürzer, gilt das als Fehler (`changed`).
- **Protokoll:** eine Zeile je Eintrag, `copy` oder `move`, mit `path`, `to`, `size`, `count`, `replaced`, `kept`, `tight`.
- **Fremde Besitzer:** Gehört ein Eintrag jemand anderem als der Ordner, in dem er liegt, darf nur sein Besitzer die Kopie öffnen (`tight`),
  die Seite sagt es. Genau so sieht es nämlich aus, wenn jemand einen Link auf einen verschlossenen Ordner untergeschoben hat. Ausgenommen
  sind Ordner von root, in die sonst niemand schreiben darf (zum Beispiel `/var/www`).
- **Derselbe Ordner unter anderem Pfad** (bind mount) zählt als derselbe Ordner.
- Wartet eine Aufgabe auf eine Antwort, gibt sie ihren Platz unter den Übertragungen frei. Zwei arbeiten also zugleich, bis zu vier sind offen.
- Reißt die Verbindung ab, während etwas ersetzt wird, holt die nächste Verbindung das Alte zurück, bevor jemand den Ordner sieht (siehe unten, „Ersetzen ohne Lücke“).
  Erst danach räumt sie auf, was unfertig liegt.
- Hat ein Ordner für seinen Besitzer kein Schreibrecht, bekommt es seine Kopie: Sonst ließe sie sich nicht an ihren Platz schieben.
- Eine Datei ohne Größenangabe (`/proc`), die nach 16 MB nicht endet, wird nicht kopiert (`not_file`). Eine volle Platte heißt `no_space`.

## Ersetzen ohne Lücke (`staged.js`, `_atOnce`)

Gilt für Hochladen, Speichern, Kopieren und Verschieben, wenn eine Datei eine andere ersetzt.

1. Die alte Datei bekommt im Papierkorb einen zweiten Namen (`hardlink@openssh.com`). Sie bleibt dabei an ihrem Platz.
2. Dort wird sie geprüft, dann noch einmal, ob am Platz dieselbe liegt.
3. Ein zweiter solcher Name und `posix-rename@openssh.com` gehen direkt hintereinander hinaus, ohne auf eine Antwort zu warten. So hat auch eine
   Datei, die in diesem Augenblick den Platz einnimmt, noch einen Namen und kommt in den Papierkorb.

**Feste Regel: Überschreibendes Umbenennen nur in privaten Ordnern** (`trash.isPrivate`). Darf ein anderes Konto den Ordner ändern, könnte es ihn vor
dem letzten Schritt gegen einen Link tauschen, und ersetzt würde eine gleichnamige Datei an anderer Stelle. Dort gilt immer der Weg über den
Papierkorb, denn dessen Umbenennen überschreibt nie. Auch neuer Code darf `replace()` (`posix-rename@openssh.com`) nur so benutzen.

In privaten Ordnern gibt es keinen Moment ohne Datei, auch wenn die Verbindung abreißt. Dann entfernt die nächste Verbindung nur den zweiten Namen.

- **Wo das nicht geht** (fremder Ordner, kein OpenSSH, FAT, eine Datei, die Linux uns nicht verlinken lässt), kommt die alte zuerst in den Papierkorb. Reißt es dann ab,
  verbindet sich GateControl von selbst neu (`_mend`, acht Versuche in etwa vier Minuten) und legt sie zurück. „Als Administrator“ geht das
  nicht, denn das Passwort ist nicht gespeichert: Dort legt sie der nächste Wechsel zum Administrator zurück. Die
  Rückfrage vor dem Speichern wichtiger Dateien sagt das (`gap`).
- **Rest:** Legt root im letzten Umlauf der Leitung eine eigene Datei an den Platz, die unser Konto nicht verlinken darf, wird sie ohne Papierkorb
  ersetzt. Andere Konten können das nicht, denn in ihren Ordnern gilt der Weg über den Papierkorb.

## Fallen anderer Konten

SFTP kennt nur Pfade. Wer in einem Ordner schreiben darf, kann einen Eintrag zwischen zwei Anfragen gegen einen Link tauschen, und die nächste
Anfrage landet dort, wohin der Link führt. Das gilt für jeden Teil der Dateien, auch für neue:

1. **Nichts Rekursives außerhalb des eigenen verschlossenen Ordners.** Mit Inhalt entfernt wird nur an einer Stelle (`tree.js`), und nur im
   Papierkorb oder in einem Ordner, in den niemand sonst schreiben darf. Unterordner anderer Konten werden erst in den verschlossenen Ordner
   geschoben und dort geleert. Sonst heißt es `no_place`.
2. **Ansehen verändert nichts.** Beim Auflisten geht höchstens eine einen Tag alte `.gc-….part`-Datei weg, mit einem einzelnen `unlink`, und nur
   mit „Lesen und ändern“. Ein liegen gebliebener Ordner dieses Namens wird angezeigt, sobald keine
   laufende Kopie mehr dazugehört, und lässt sich löschen.
3. **Unfertiges entsteht dort, wo es niemand tauschen kann** (`trash.js`, `place`). Ein Upload liegt neben seinem Ziel nur, wenn dort niemand
   sonst schreiben darf. Geht beides nicht, wird er nur über seine offene Datei geschrieben und kann nach einem Abriss nicht weitergehen.
4. **Geändert wird nur im Ordner, den die Person gesehen hat.** Ist er ein anderer oder inzwischen ein Link, heißt es `moved`. Das gilt für alles,
   was etwas ändert, und für das Öffnen eines Textes. Umbenannt wird nur über `move()` und angelegt nur über `make()` (`move.js`):
   - Die letzte Prüfung geht unmittelbar vor der Änderung hinaus. Mit der Änderung zusammen, ohne auf Antworten zu warten, wird der Ordner davor
     und danach noch einmal aufgelöst. So ist bekannt, wo sie wirklich stattfand.
   - **Ist es die richtige Datei?** Dürfen andere den Ordner ändern, bleibt sie von vorher an offen. Sie wird
     davor und danach angesehen, und was am neuen Platz liegt, muss dazwischen liegen. So geht auch ein Log, in das dauernd geschrieben wird.
   - **Beweis** (`isOpen`): An der offenen Datei wird kurz die Zugriffszeit geändert. Ändert sie sich am fraglichen Pfad mit, ist es dieselbe. Er ist
     immer nötig, wo andere ändern dürfen: Für einen Augenblick getauscht, könnte es eine andere Datei sein, die nur genauso aussieht. Das Änderungsdatum verliert dabei die Bruchteile
     der Sekunde, SFTP kennt keine. Lässt das Gerät keinen Beweis zu (`null`,
     zum Beispiel weil die Datei einem anderen gehört), zählt der Vergleich, und ein getauschter Ordner heißt `moved`.
   - **Öffnen darf nie warten** (`hold`): Eine Pipe, die jemand an den Platz legt, würde den SFTP-Dienst sonst anhalten. Wo andere ändern dürfen, wird
     ein Ordner deshalb als Ordner geöffnet und eine Datei zum Lesen und Schreiben. Geschrieben wird nichts,
     aber Programme, die den Ordner überwachen, sehen ein zusätzliches „nach Schreiben geschlossen“. Ausführbare Dateien werden nur zum Lesen
     geöffnet, sonst ließen sie sich in dem Augenblick nicht starten. Darf das Konto die Datei nur lesen, wird
     unmittelbar davor noch einmal nachgesehen, ein kleiner Rest bleibt.
   - **Dateien anderer Konten werden nicht geöffnet,** wo andere ändern dürfen. Ihr Besitzer könnte jedes Öffnen aufhalten (Leihsperre), länger als
     eine Anfrage dauern darf. Bei ihnen wird nur verglichen. War der Ordner für einen Augenblick getauscht, kann deshalb eine andere Datei
     desselben Kontos in den Papierkorb kommen, umbenannt oder verschoben werden, ohne dass es auffällt. Vernichtet wird dabei nichts, solange es
     einen Papierkorb gibt.
   - Kam etwas anderes, wird es zurückgelegt, aber nur mit Beweis: Der Pfad führte schon unmittelbar vor dem Umbenennen woandershin,
     der Ordner dort gehört uns allein und wurde genau in diesem Augenblick verändert, und was kam, gehört dem eigenen Konto. Sonst ließe sich auch der Rückweg umlenken oder eine fremde Datei an einen
     Systemort bringen. Ohne Beweis bleibt es, wo es ist, und das Protokoll nennt es (`in_bin`).
     Auch jedes Zurücklegen steht im Protokoll (`put_back`).
   - **Ein Programm erneuert die Datei** in genau diesem Augenblick (schreibt sie neu und benennt sie um): Dann kommt die neue in den Papierkorb, und an
     ihrem Platz ist keine. Konnte niemand sonst den Ordner selbst tauschen (alles darüber gehört root oder dem eigenen Konto), stimmen Besitzer
     und Rechte und ist der Platz frei, geht sie zurück, und die Seite meldet `changed`. Sonst bleibt sie im Papierkorb, denn sie könnte aus einem
     anderen Ordner sein und käme in fremde Hände. Das Protokoll nennt die Stelle.
   - **Endgültig gelöscht wird in Ordnern, die andere ändern dürfen, nie sofort** (`trash.shared`). Der Eintrag kommt in den Papierkorb, und die Seite
     sagt es (`kept`). Ein Tausch hin und zurück in einem Augenblick lässt sich über SFTP nicht sicher erkennen. Sofort endgültig
     geht es nur hier: als Konto in eigenen Ordnern, in die nicht jeder schreiben darf, und als root
     in Ordnern, die root gehören und in die sonst niemand schreiben darf. Für root ist also auch der Heimordner eines Kontos ein fremder Ordner.
     Jeder Ordner darüber muss ebenso sicher sein: Als root darf dort auch keine Gruppe schreiben. Als Konto zählt eine Gruppe nur, wenn laut
     `/etc/group` und `/etc/passwd` noch jemand darin ist (umask 002 mit eigener Gruppe ist üblich). Kennt das Gerät Konten auch
     von woanders (`nsswitch.conf` nennt mehr als `files`, `compat` und `systemd`, ist nicht lesbar, oder es gibt eine Zeile mit `+`), gilt sie nie als eigene. Zusatzrechte
     (ACL) zeigt SFTP nicht. Hat jemand darüber Schreibrecht in einem Ordner mit eigener Gruppe, bleibt das unbemerkt. Was schon im Papierkorb liegt, lässt sich immer endgültig löschen.
   - Umbenennen im selben Ordner geht über den Papierkorb, wenn dort andere etwas ändern dürfen. So ist immer eine der beiden Seiten sicher.
     Das sind mehr Anfragen: bei 40 ms Leitung etwa 1,7 statt 0,5 Sekunden. Ein
     normales Konto ohne Papierkorb dort benennt direkt um und löscht auf Nachfrage direkt. Der Ordner wird dabei davor und danach aufgelöst, eine
     Abweichung heißt `moved` und steht im Protokoll (`astray`). Rückgängig machen lässt sich das Löschen dann nicht,
     und ein Tausch hin und zurück innerhalb einer Anfrage bleibt dabei unbemerkt.
   - Kann etwas im falschen Ordner gelandet sein und ließ sich nicht zurücknehmen, sagt das Protokoll es bei der Änderung (`astray`).
   - Was root für ein anderes Konto anlegt (hochladen, speichern, kopieren, neuer Ordner), gehört in so einem Ordner root, bis bewiesen ist, dass es
     am richtigen Platz liegt. Erst dann bekommt es über die offene Datei seinen Besitzer (`give`). Ein kopierter Ordner ist bis dahin verschlossen.
     Lässt das Gerät keinen Beweis zu, bleibt es bei root, und die Seite sagt es (`root`).
   - setuid und setgid bekommt ein neuer Inhalt nie, weder beim Ersetzen und Speichern noch als Kopie. Hatte die alte Datei sie, sagt es die Seite
     (`special`).
   - Beim Lesen eines Ordners zum Kopieren wird der echte Pfad davor und danach verglichen (`changed`).
   - **Bleibt unbemerkt:** Liegt hinter einem kurz getauschten Ordner ein harter Link auf dieselbe Datei, wird dieser Name genommen. Es ist dieselbe
     Datei. Und lässt sich nichts beweisen (`null`) oder nichts öffnen (Links), kann es ein Zwilling sein: gleich in Besitzer, Rechten, Größe und
     Zeit. Vernichtet wird dabei nichts, solange es einen Papierkorb gibt.
   - **Rest:** SFTP kann nicht „nur, wenn es noch derselbe Ordner ist“ umbenennen. Eine Datei kann für einen Augenblick im Papierkorb sein, bevor
     sie zurückkommt. Reißt die Verbindung genau dann ab, bleibt sie dort.
5. **Was offen ist, wird mit dem verglichen, was am Pfad liegt** (`same.js`): echter Pfad, Besitzer, Gruppe, Rechte, Größe und Zeit, beim Kopieren
   auch mit der gelesenen Liste (`changed`). Eine Datei, die nur wächst, gilt weiter als dieselbe. Das gilt für Kopieren,
   Herunterladen, Textdateien und ZIP (dort steht der Eintrag dann unter „Nicht enthalten“).
6. **Überschreibendes Umbenennen nur in privaten Ordnern** (siehe „Ersetzen ohne Lücke“).
7. **uid 0 ist root,** ob über sudo oder direkt angemeldet. Welches Konto es ist, sagt `/proc/self/status`, nicht der Besitzer des Heimordners.
   Wer sich direkt als root anmeldet und dort keinen sicheren Papierkorb hat, kann einen Ordner hier deshalb nicht löschen (`no_trash`), so wie
   „Als Administrator“. Das geht dann nur im Terminal.

Neue Funktionen bekommen dafür Tests in `tests/remote_files_traps*.test.js`, die im schlimmsten Augenblick tauschen.

## Text bearbeiten (`text.js`)

Ein Klick auf eine Datei, die kein Bild und kein Archiv ist, öffnet sie als Text, bis 1 MB. HTML und Skripte sind dort nur Text. Ein Null-Byte
bedeutet `no_text`, dann bietet die Seite das Herunterladen an.

- **Nie still überschreiben:** `text` liefert mit dem Inhalt seinen SHA-256 (`stamp`). Gespeichert wird mit einem Upload, der ihn mitschickt.
  Ist der Inhalt auf dem Gerät ein anderer, gibt es `stale`, und nichts wird bewegt. Größe und Uhrzeit reichen dafür nicht. Verglichen wird noch
  einmal, wenn die alte Fassung schon im Papierkorb liegt: Hat in diesem Augenblick jemand geschrieben, kommt sie zurück.
- **Bei `stale` fragt die Seite:** meine als Kopie speichern, neu laden, trotzdem ersetzen. Ersetzt wird nur die Fassung, die der Person dabei
  gemeldet wurde (`upload_finish` mit `stamp`). Ändert sich die Datei noch einmal, wird wieder gefragt.
- **Was zählt:** Der Fingerabdruck enthält auch Besitzer, Gruppe und Rechte. Derselbe Text in einer Datei, die jetzt andere lesen dürfen, ist
  nicht mehr dieselbe Datei. Die Seite sagt das dazu.
- **Kopie und Neuanlegen:** „Meine als Kopie speichern“ übernimmt die Rechte des Originals, als Administrator auch Besitzer und Gruppe, nie mehr,
  als beim Öffnen galt. Ist das Original weg, gehört es inzwischen jemand anderem oder lässt sich der Besitzer nicht halten, bekommt die neue
  Datei `0600` (`tight`), und die Seite sagt es.
- **Rückfrage bei wichtigen Dateien:** Bei Systemdateien (`danger: 'system'`, `paths.js`) und `authorized_keys` (`'login'`) sagt die Seite
  einmal je geöffneter Datei vor dem ersten Speichern, was ein Fehler anrichten kann. Getippt werden muss nichts, gesperrt ist nichts.
- **Unsichtbare Zeichen:** Eine Leiste nennt Anzahl und Zeile, auch bei Zeichen, die die Schreibrichtung ändern. Der Text bleibt, wie er ist.
- **Die vorige Fassung** liegt nach jedem Speichern im Papierkorb.
- **Was bleibt:** Rechte, Besitzer und Gruppe. Lassen sich Besitzer oder Gruppe nicht erhalten, wird nicht gespeichert (`keeps_owner`). Die
  Seite bietet eine Kopie an und nennt „Als Administrator“ nur, wer es darf. Zeilenenden bleiben je Zeile, ebenso die Markierung am Dateianfang (BOM). Dateien ohne UTF-8 werden
  Byte für Byte erhalten. Passt ein neues Zeichen nicht hinein, fragt die Seite, ob sie als UTF-8 gespeichert werden soll.
- **Links:** Gezeigt und gespeichert wird die Datei, auf die der Link führt. Der Link bleibt. Wird die Datei selbst inzwischen zu einem Link,
  folgt das Speichern ihm nicht.
- **Schreibgeschützt** (`locked`, niemand darf schreiben): Die Seite fragt einmal.
- **Mehrere Namen (harte Links):** Die anderen Namen behalten nach dem Speichern den alten Inhalt. Die Seite sagt das vorher. Die Zahl steht nur
  in der Listenzeile von OpenSSH (`links`), andere Server nennen sie nicht. Wer die Datei über einen Link öffnet, bekommt den Hinweis nicht.
- Zugriffslisten (ACL) gehen beim Speichern verloren.
- **Protokoll:** `open` beim Öffnen, `upload` mit `replaced` beim Speichern, nie der Inhalt.
- „Neue Datei“ legt eine leere Datei an, nie über eine vorhandene, und öffnet sie.

## Bilder ansehen

Die Seite holt das Bild wie einen Download (`download` mit `view`), höchstens 30 MB (`too_large`, das prüft auch der Server), und zeigt es als `<img>` aus dem Speicher des Browsers.

- Was es ist, sagen die ersten Bytes, nie der Name: PNG, JPEG, GIF, WebP, AVIF, BMP, ICO. Alles andere wird nicht gezeigt, nur heruntergeladen.
- **Sehr große Bilder:** Eine kleine Datei kann ein Bild enthalten, das beim Anzeigen Gigabytes braucht. Die Seite liest die Abmessungen aus dem
  Dateikopf (`pictureSize`), ohne zu dekodieren. Über 50 Megapixel, oder wenn die Datei sie nicht nennt, bietet sie „Herunterladen“ und
  „Trotzdem anzeigen“ an.
- **SVG** ist Text. Es kann Skripte enthalten und wird nie als Bild oder Seite geöffnet.
- Das Protokoll sagt `open` statt `download`. Ein Bild zählt als eine Übertragung der Person und endet mit dem Zugang.
- Wie jeder Download wird es mit der Datei am Pfad verglichen (`same.js`). Tauscht jemand sie beim Öffnen aus, kommt nichts an (`changed`).

## ZIP herunterladen (`zip.js`)

Ordner und mehrere Dateien kommen als ein ZIP. Es entsteht beim Herunterladen in GateControl. Auf dem Gerät läuft kein Programm, und nirgends
wird es gespeichert. Entpackt wird nichts, ZIP-Dateien auf dem Gerät bleiben gewöhnliche Dateien.

- **Vorher zählen:** `zip` sieht erst alles durch: höchstens 50.000 Einträge (`too_many`), 20 GB vor dem Packen (`zip_large`), 30 Sekunden
  (`zip_slow`). Die 20 GB gelten beim Packen noch einmal für das, was wirklich gelesen wird. Dateien ohne
  Größenangabe (`/proc`) kommen bis 2 MB ganz hinein, längere bleiben draußen und stehen in der Liste. Abgeschnitten wird nie.
- **Links** unterhalb der Auswahl werden weder verfolgt noch eingepackt, ebenso Pipes und Geräte. Ein selbst ausgewählter Link steht wie beim
  Herunterladen für sein Ziel. Ist er einer von mehreren ausgewählten Einträgen, fällt das leicht nicht auf: Als root bleibt er dann draußen und
  steht in der Liste. Als Konto wird ihm gefolgt, und Seite (`links`) und Protokoll nennen sein Ziel. Wird eine Datei nach dem Zählen gegen einen Link getauscht, bleibt sie draußen.
- **Gepackt wird, was angezeigt war:** Die Seite schickt mit, was sie zu jedem Eintrag angezeigt hat (`seen`: Datei, Ordner, Link). Stimmt das nicht
  mehr, heißt es `changed`. Als root kommt bei einem einzeln ausgewählten Link zuerst nur sein Ziel zurück (`ask`). Erst mit der Zustimmung zu genau
  diesem Ziel (`to`) wird gezählt und gepackt.
- **Was fehlt,** steht mit Grund in „Nicht enthalten.txt“ am Ende des ZIP, auch Dateien ohne Leserechte. Die Seite sagt es dazu.
- **Namen** sind für jedes System harmlos: `\ / : * ? " < > |`, Steuer- und Schreibrichtungszeichen werden zu `_`, ebenso Punkte und
  Leerzeichen am Ende. Kein Name führt beim Entpacken aus dem Zielordner heraus, und keiner verdeckt einen anderen (sonst „(2)“), auch
  nicht auf Windows und macOS, die Groß- und Kleinschreibung nicht unterscheiden. Vor Gerätenamen (`CON`, `NUL`, `COM1` …) steht ein `_`.
- Rechte ohne setuid und setgid und die Uhrzeit stehen im ZIP, Besitzer nicht. Ab 4 GB wird ZIP64 benutzt.
- Zählt als eine Übertragung, höchstens zwei gezählte warten auf das Abholen (60 Sekunden). Endet der Zugang, bricht der Download ab.
- Protokoll: eine Zeile `download` mit `zip`, `count` (Dateien), `chosen` und der Größe des ZIP.

## Suche (`find.js`)

Gesucht wird nach einem Teil des Namens, im geöffneten Ordner und allen darunter. Groß- und Kleinschreibung zählt nicht. Auf dem Gerät läuft
dafür kein Programm, GateControl liest die Ordner einen nach dem anderen, die nahen zuerst. In Dateien wird nicht hineingesehen.

- **Takt:** `find` beginnt, `find_go` sucht je höchstens 1,2 Sekunden weiter und liefert die neuen Treffer. Fragt niemand mehr, steht die Suche
  still und ist nach 2 Minuten weg. `find_stop` bricht ab. Je Bereich läuft eine Suche, eine neue beendet die alte.
- **Links** werden gefunden, aber nie verfolgt, auch keiner, der inzwischen an der Stelle eines Ordners liegt.
- **Grenzen:** 500 Treffer, 200.000 Einträge, 40 Ebenen, 2 Minuten Arbeit, 10 Sekunden und 20.000 Einträge je Ordner.
- **Was fehlt, wird gesagt:** „Nicht alles wurde durchsucht“ steht über den Treffern, auch wenn es keine gibt, mit dem Grund (`over`, `left`):
  Grenze erreicht, abgebrochen, Ordner nicht zu öffnen, zu groß oder zu tief. `/proc` und `/sys` bleiben draußen, wenn die Suche nicht dort beginnt.
  Versteckte Einträge sind nur dabei, wenn die Liste sie zeigt. Auch das steht dort. Der Papierkorb wird nie durchsucht.
- **Treffer** stehen in der gewohnten Liste mit ihrem Ordner unter dem Namen. Jede Aktion geschieht dort, wo der Treffer liegt.
- „Nur lesen“ genügt. Das Protokoll nennt den Ordner (`find`), nicht den Suchtext.

## Rechte (`rights.js`)

Ein Dialog zeigt, was Besitzer, Gruppe und alle anderen dürfen, dazu die Zahl für `chmod`. Geändert wird immer genau eine Datei oder ein Ordner,
nie, was darin liegt.

- **Links werden nie verfolgt, ein Tausch wirkt nicht:** Datei oder Ordner wird geöffnet, mit dem Gezeigten verglichen (`openSame`: echter Pfad,
  Besitzer, Gruppe, Rechte), und die Rechte werden an der offenen Datei gesetzt. Dürfen andere den Ordner ändern, wird vorher bewiesen, dass die
  offene Datei die am Pfad ist (`isOpen`). Was danach an den Pfad gelegt wird, ist nicht betroffen.
  Nur wer seine eigene Datei nicht einmal lesen darf, geht über den Pfad, mit `lsetstat@openssh.com` (OpenSSH ab 8.0, sonst `unsupported`).
  Das folgt einem Link nie. Ordner und Datei werden davor und danach verglichen, eine Abweichung nennt das Protokoll (`astray`). Als root gibt es diesen zweiten Weg nicht.
- **Nur, was die Person gesehen hat:** Sind die Rechte inzwischen andere, gibt es `changed`, und der Dialog öffnet sich neu.
- **Nur der Besitzer** darf ändern. Was root oder jemand anderem gehört, geht nur „Als Administrator“ (`denied`), der Dialog zeigt es zum Ansehen.
- **setuid und setgid** stehen unter „Besondere Rechte“. Wer sie neu setzt, bekommt eine deutliche Warnung, und der Server verlangt die
  Zustimmung (`special`). Sind sie schon da, bleiben sie, wenn man sie nicht wegnimmt.
- **Systemordner** und `.ssh` verlangen wie beim Löschen den eingetippten Namen (`system`).
- **Aussperren:** Dürfen andere im Heimordner, in `.ssh` oder in `authorized_keys` schreiben, lehnt der SSH-Server des Geräts den Schlüssel ab, und
  auch GateControl kommt nicht mehr hinein. Dann fragt die Seite noch einmal (`login`). Als root zählt auch der Heimordner des Kontos.
- **Laufwerke ohne Rechte** (FAT, zum Beispiel `/boot/firmware`) heißen `no_rights`. Verglichen wird nach dem Ändern, was wirklich gilt.
- Protokoll: `chmod` mit `was` und `mode`. „Nur lesen“ zeigt die Rechte, ändert sie aber nicht.

## Pfad ins Terminal einfügen

Neben einem Terminal, in das die Person schreiben darf, bietet das Menü an, den Pfad eines Eintrags in die Zeile zu setzen, die gerade
getippt wird. Bis zu 100 ausgewählte Einträge gehen zugleich, mit Leerzeichen getrennt.

- **Es wird nichts abgeschickt.** Der Text endet mit einem Leerzeichen, nie mit einem Zeilenumbruch. Abschicken muss die Person selbst.
- **Immer in einfachen Anführungszeichen** (`shellPath`), ein Name kann also nie als Befehl gelesen werden. Anführungszeichen und Backslash
  stehen einzeln außerhalb (`'a'\\'b'`), damit es auch in fish stimmt. Steuerzeichen, Zeilenumbrüche,
  unsichtbare Zeichen und Bytes, die kein UTF-8 sind, stehen als Zahlen darin (`$'…\012…'`). bash, zsh und ksh lesen sie zurück, andere
  Shells nicht.
- **Zweite Sperre im Terminal** (`GCTerm.insert`): Text mit einem Steuerzeichen nimmt es nie an, egal woher er kommt.
- Eingefügt wird wie aus der Zwischenablage, also als „bracketed paste“, wenn das Programm darum bittet.
- Ist das Terminal nicht verbunden, sagt es die Seite. Am Handy schließt sich die Dateiliste danach, weil sie das Terminal verdeckt.
- Dateien auf einer eigenen Seite und reine Ansichts-Sitzungen haben den Menüpunkt nicht.

## Mit den Rechten des Kontos ändern („Weg 2“)

**Stand:** Alle vier Schritte sind gebaut. In Zeile 6 läuft jede Änderung über den Kanal des Kontos, und die Seite sagt unter der Liste „mit den Rechten von …“.
Die Ausnahmen stehen bei den einzelnen Aktionen: was root oder einem dritten Konto gehört oder gehören soll, geht über root mit den Regeln aus
„Fallen anderer Konten“.

„Als Administrator“ in einem Ordner, der einem anderen Konto gehört, soll nicht root ändern, sondern ein Kanal mit genau den Rechten dieses
Kontos. Führt ein untergeschobener Link woandershin, lehnt das Gerät selbst ab. Dann hängt nichts mehr davon ab, ob ein Tausch bemerkt wird.

**Grundsatz.** Welcher Weg gilt, soll nur entscheiden, was das Konto **nicht selbst ändern kann**: der Besitzer des Ordners, die Besitzer und Rechte der
Ordner darüber, die ihm nicht gehören, und die Einträge in `/etc/passwd` und `/etc/group`. Könnte es den Weg beeinflussen, würde es sich den mit root
aussuchen. **Fünf Ausnahmen** lassen sich nicht vermeiden: Mit `chsh` kann es seine Shell ändern (nur auf eine aus `/etc/shells`, nennt die auch `nologin`,
gilt es danach als Dienstkonto). Es kann eine Datei oder einen Ordner von root, der schon in seinem Bereich liegt, an den Namen schieben, um den es geht.
Ein drittes Konto kann seinen Ordner darüber sperren. Und wo ein Administrator FUSE mit `allow_other` erlaubt hat, kann ein eigenes Laufwerk des
Kontos für seine Ordner einen anderen Besitzer nennen. Mit eigenen Unterkennungen (`/etc/subuid`, zum Beispiel für Container ohne root) kann das Konto
schließlich Ordner anlegen, die einer solchen Kennung gehören und damit keinem Anmeldekonto. In allen fünfen gilt dann `move()` mit seinem Schutz aus „Fallen anderer Konten“, nie root ohne
diesen Schutz.

**Lässt es sich nicht sagen, geschieht nichts** (`account_unclear`): Lassen sich der Ordner, der Heimordner des Kontos oder `/etc/passwd` nicht lesen, oder
liegt über dem Heimordner ein FUSE-Laufwerk, das einen anderen Besitzer nennt oder ihn als nicht vorhanden meldet, wird die Änderung abgelehnt. Das Konto könnte so einen Fehler selbst auslösen. Nur ein
sauber gelesenes „kein Anmeldekonto“ führt zu `move()`. Ansehen geht weiter.
Gelesen wird das alles über den root-Kanal. Der Weg steht fest, **bevor** etwas geschieht, und die Seite nennt ihn. Nach einem Fehlschlag wird er nie
gewechselt.

### Welcher Weg (`wayFor(dir)`), der Reihe nach

| | Ordner | Weg |
|---|---|---|
| 1 | gehört root, bis zur Wurzel kann ihn niemand sonst ändern (`isPrivate`) | root wie bisher |
| 2 | gehört root, andere dürfen hineinschreiben (`/tmp`, Gruppenordner) | root über `move()` |
| 3 | gehört einem Dienstkonto oder einer Kennung ohne passendes Anmeldekonto | root über `move()` |
| 4 | gehört einem Anmeldekonto, das dort nicht hinkommt: Ein Ordner darüber, der ihm nicht gehört, lässt es nicht durch (`/root`, `/var/lib/docker`) | root über `move()` |
| 5 | gehört einem Anmeldekonto, aber auf dem Gerät geht kein Kanal (altes `setpriv`, `MaxSessions`, `/proc` fehlt oder ist für root nicht lesbar), oder beide sind an andere Konten vergeben | root über `move()` |
| 6 | gehört einem Anmeldekonto, sonst | **Kanal des Kontos** |

- **Dürfen im Ordner mehrere schreiben,** bleibt es bei Zeile 6: Was der Besitzer nicht darf, kann dort auch kein Tausch anrichten. Im Kanal gelten dann die
  Regeln für ein normales Konto, auch `shared()` samt „allein in der Gruppe“ (umask 002).
- **Ein Ordner darüber gehört einem dritten Konto:** ebenso Zeile 6. Dieses kann den Ordner tauschen, aber nur gegen etwas, das der Besitzer ohnehin
  ändern darf. Die Seite sagt „Hier dürfen mehrere schreiben“.
- **Anmeldekonto** heißt: Eintrag in `/etc/passwd`, Shell steht in `/etc/shells` und ist nicht `nologin` oder `false`, der Heimordner gehört diesem Konto, und
  alle Ordner darüber gehören root. Dass der Heimordner verschlossen ist, wird **nicht** verlangt, denn das könnte das Konto ändern.
- **Durchkommen** (Zeile 4) wird aus Besitzer, Gruppe und Rechten jedes Ordners bis zur Wurzel berechnet. Ordner, die dem Konto selbst gehören, zählen
  dabei als offen: Sperrt es sich selbst aus, gibt es eine Ablehnung und nicht root.
- **Einzelne Einträge:** Ein Ordner in seinem Ordner, der ihm nicht gehört (oft mit sudo angelegt), geht immer über `move()`, denn das Konto darf ihn nicht
  verschieben. Eine Datei, die ersetzt wird und ihm nicht gehört, ebenso. Dateien anderer liest der root-Kanal (`openSame`).

Für die Zeilen 2 bis 5 gelten alle Regeln und Grenzen aus „Fallen anderer Konten“. Verschieben und Kopieren bestimmen den Weg für Quelle und Ziel getrennt.

### Wann root weiter selbst über Pfade ändert

Immer mit den Regeln aus „Fallen anderer Konten“ (`move()`, `give`, Papierkorb von root), außer im ersten Fall, in dem niemand sonst etwas tauschen kann:

1. **Ordner, die nur root ändern kann** (Zeile 1).
2. **Gemeinsame Ordner, die root gehören,** wie `/tmp` oder Gruppenordner (Zeile 2).
3. **Ordner von Diensten und Kennungen ohne Anmeldekonto,** wie `www-data` oder aus Containern (Zeile 3).
4. **Ordner eines Kontos, in die es selbst nicht kommt** (Zeile 4).
5. **Kein Kanal möglich:** Das Gerät sagt ausdrücklich nein, oder beide Kanäle gehören schon anderen Konten (Zeile 5). Ein verlorener Kanal oder eine unklare Antwort gehört
   nicht dazu, dann wird abgelehnt.
6. **Im Ordner eines Kontos (Zeile 6) nur für Dinge, die nicht ihm gehören:**
   - einen Ordner von root oder einem Dritten löschen, umbenennen oder verschieben (bei einzelnen Dateien tut das das Konto),
   - die Rechte einer Datei oder eines Ordners von root oder einem Dritten ändern,
   - eine Datei ersetzen, die root oder einem Dritten gehört,
   - Neues anlegen, das root oder einem Dritten gehören soll,
   - einen Text speichern, der beim Öffnen nicht (oder nicht sicher) dem Konto gehörte,
   - eine Kopie, bei der jemand etwas untergeschoben haben könnte (`_mayOwn`).

### Der Kanal (`open.js`, `openAs`)

1. **Zahlen.** uid, gid und **jede einzelne Gruppe** sind ganze Zahlen von 1 bis 4294967294, ohne 65534, ohne führende Null. Geprüft wird in GateControl **und** noch einmal im
   Skript auf dem Gerät. Das ist keine Formsache: `setpriv` mit 4294967295 oder 4294967296 bleibt root mit allen Rechten,
   und `--groups=4294967296` ergibt die Gruppe 0 (nachgemessen). Alles andere
   beendet den Kanal. Im Befehl steht nie ein Name, ein Pfad oder etwas von der Seite.
2. **Nichts von root geht mit.** Vor dem Wechsel: alle Dateien außer 0 bis 2 geschlossen, `cd /`, Umgebung leer bis auf `PATH=/usr/bin:/bin` (`env -i`), umask
   022, keine Speicherabbilder, höchstens 1024 offene Dateien, die Grenze für die Zahl der Prozesse aufgehoben, wo root das darf (sonst könnte das Konto den Wechsel mit vielen
   Prozessen verhindern). Alle Programme mit festem Pfad. Dann `exec setpriv` mit `--no-new-privs`,
   `--inh-caps=-all`, `--ambient-caps=-all`, `--bounding-set=-all`.
3. **Kann das Gerät das?** Bevor der Kanal sich bereit meldet, probiert das Skript genau diese Optionen an `/bin/true`. Altes util-linux oder BusyBox
   scheitert dort, und es gilt Zeile 5.
4. **Gruppen so wenige wie möglich** (`--groups`): die Hauptgruppe des Kontos und die Gruppe des Ordners, für den der Kanal entsteht, wenn das Konto laut
   `/etc/group` darin ist. Nie Gruppe 0 und nie eine, mit der man root werden oder Geräte lesen kann: docker, lxd, incus, libvirt, kvm, disk, sudo, wheel,
   admin, adm, shadow, systemd-journal.
5. **Beweis durch root, nicht durch das Konto.** Das Skript nennt vor dem Wechsel seine Prozessnummer, sie bleibt beim `exec` gleich. Der root-Kanal liest
   `/proc/<pid>/status` und verlangt: Name `sftp-server`, kein beendeter Prozess (`State` nicht Z oder X), alle vier uid-Werte und alle vier gid-Werte richtig, genau die erwarteten Gruppen, `CapEff`,
   `CapPrm`, `CapBnd` und `CapAmb` null, `NoNewPrivs` 1. **Erst danach** schickt GateControl das erste Byte SFTP. Stimmt etwas nicht, wird der Kanal
   geschlossen, und das Konto gilt als verloren (siehe unten). Ob root `/proc` überhaupt lesen kann, steht vorher fest: `whoami()` des root-Kanals
   liefert sonst nichts, dann gilt Zeile 5. `hidepid` stört nicht, root sieht trotzdem alle Prozesse.
6. Ein Kanal gehört für immer zu einem Konto. Zurück zu root oder zu einem anderen geht es nicht.

**Woher die Kanäle kommen.** Höchstens zwei Konten zugleich.

- *Mit sudo-Passwort:* erst der root-Kanal. Stimmt das Passwort, danach **nacheinander** zwei Vorratskanäle, beim ersten Fehlschlag ist Schluss. So zählt
  ein falsches Passwort auf dem Gerät nur einmal.
- *Ohne sudo-Passwort und bei direkter Anmeldung als root:* erst bei Bedarf, ohne Vorrat. Bei direkter Anmeldung geht es sogar ohne sudo, derselbe Befehl
  läuft über einen zweiten Kanal der Verbindung. Sie ist deshalb nicht ausgenommen.
- *Das Passwort* liegt als Buffer vor, wird nach dem letzten Vorratskanal oder dem ersten Fehlschlag sofort überschrieben, ebenso wenn der Zugang vorher
  endet, spätestens 20 Sekunden, nachdem der root-Kanal da ist. Der Text aus der Anfrage des Browsers lässt sich in Node nicht überschreiben. Er wird nirgends festgehalten.

### Verlorener Kanal

Das Konto kann seinen Kanal selbst beenden oder verhindern, dass er entsteht (zum Beispiel mit zu vielen Prozessen). Deshalb: Scheitert der Wechsel zu
einem Konto, widerlegt root den Beweis oder endet sein Kanal, ist dieses Konto **bis zum Ende von „Als Administrator“ verloren**. In seinen Ordnern wird dann
nichts mehr geändert, auch nicht über root (`account_lost`): „Die Verbindung mit den Rechten von … ist abgebrochen. Beende ‚Als Administrator‘ und starte es
neu.“ Ansehen geht weiter. Eine Änderung, die gerade lief, steht als `unclear` im Protokoll und wird nicht über root zu Ende gebracht. Zeile 5 gilt nur,
wenn für dieses Konto noch gar kein Versuch begonnen hat.

**Nur ein ausdrückliches Nein ist „kann es nicht“.** Zeile 5 gilt nur, wenn das Gerät es wirklich ablehnt: die eigene Marke „kein passendes `setpriv`“ oder „root darf hier
Kennungen oder Rechte nicht ändern“ (`CapBnd` ohne `SETUID`, `SETGID` oder `SETPCAP`, in manchen Containern), keine weiteren
Kanäle (`exec_refused`, nur wenn das Gerät beim Öffnen einen Grund nennt) oder eine verständliche Ablehnung von sudo. Alles andere sagt nichts: keine Antwort in der Zeit, ein Ende ohne Marke (etwa kein Speicher oder
kein Platz für einen weiteren Prozess), `sudo_failed`, ein Kanal, in dem nichts startete (`exec_failed`). Dann wird die Änderung abgelehnt (`account_unclear`, ohne Passwort geht es beim nächsten Versuch vielleicht). Mit Passwort lässt
sich ein Vorratskanal nicht nachholen, dann gilt das wie ein verlorener Kanal. Ebenso, wenn ein Vorratskanal von selbst endet, bevor er gebraucht wurde.

**Eine einzelne Anfrage** darf über den Kanal eines Kontos höchstens 60 Sekunden dauern (sonst 200): Wer dort antwortet, läuft mit den Rechten des Kontos und könnte
Antworten tröpfeln lassen.

**Papierkorb des Kontos nicht brauchbar** (falsche Rechte, offener Heimordner, etwas anderes an seiner Stelle): Die Ansicht zeigt den von root und sagt es dazu
(`unread: account_trash`). Leeren wird ganz abgelehnt, bevor etwas geleert ist. Einzelne Einträge von root lassen sich weiter entfernen.

**Solange ein Konto verloren ist,** zeigt der Papierkorb an seinen Orten nur den von root und sagt, dass der des Kontos gerade nicht lesbar ist. Leeren wird ganz
abgelehnt, sonst bliebe einer von beiden unbemerkt voll. Bei direkter root-Anmeldung rät die Seite, „Dateien“ zu schließen und neu zu öffnen.

### Was über welchen Kanal läuft

- **Die Ordnerliste kommt immer vom root-Kanal,** ebenso alles, wonach entschieden wird. Der Kanal des Kontos liefert nur Inhalte seiner Dateien und das
  Ergebnis seiner eigenen Änderungen.
- **Seinen Antworten wird nicht geglaubt.** Das Konto könnte den Prozess beeinflussen. OpenSSH sperrt das, darauf verlassen wir uns nicht. Sein „ok“ steht im
  Protokoll als „laut Konto …“ (`by`), und nie folgt daraus etwas, das root tut.
- Nach einer Ablehnung (`denied`) versucht root es nicht selbst. Genau diese Ablehnung ist der Schutz.
- Daten von einem Kanal zum anderen laufen durch GateControl, nie über einen Pfad, den beide öffnen.
- Hängt der Kanal (Pipe, Leihsperre), wird er nach der Zeitgrenze geschlossen, das Konto ist verloren, root bleibt benutzbar.
- Der KI-Assistent bekommt davon nichts.

### Wohin Gelöschtes kommt

Das steht mit dem Weg vorher fest, und die Seite sagt es in der Rückfrage:

| Fall | Ziel |
|---|---|
| Kanal des Kontos, Eintrag gehört ihm oder ist eine Datei | Papierkorb dieses Kontos, „Papierkorb von …“ |
| dort ist gerade kein sicherer Papierkorb möglich (Heimordner offen für andere) | keiner. Die Seite fragt wie bei einem normalen Konto, ob endgültig gelöscht werden soll. **Nie** der von root |
| Weg über `move()`, auch jedes Dienstkonto wie `www-data` | Papierkorb von root. Ein Heimordner wie `/var/www` kann öffentlich abrufbar sein, dort entsteht nie einer |
| anderes Dateisystem | Papierkorb des Kontos auf diesem Laufwerk (`.Trash-<uid>`), wenn es ihn dort anlegen darf. Sonst wie Zeile 2 |

Der Papierkorb an einem solchen Ort zeigt beide, den des Kontos und den von root, mit dem Namen an jedem Eintrag. Was im Papierkorb des Kontos liegt, sagt dessen
eigener Kanal: root öffnet dort nichts, denn das Konto könnte eine Pipe oder einen Link hineinlegen. Auch der Kanal öffnet nur gewöhnliche
Dateien. Wer nur ansehen darf, entfernt dabei nichts. Einträge, die älter als 30 Tage sind, entfernt der Kanal, wenn er
das erste Mal gebraucht wird.

### Hochladen und Speichern

- **Ein Upload bleibt auf dem Weg, auf dem er begann.** Teil, alte Datei und neuer Name laufen über den Kanal des Kontos, das Teil liegt dort, wo nur das Konto
  hinkommt, die alte Datei kommt in seinen Papierkorb (`_uploader`).
- **Über root (`move()` mit `give`)** geht es, wenn das Neue root oder einem dritten Konto gehören soll, oder wenn die Datei, die ersetzt wird oder deren Rechte
  eine Kopie übernimmt, nicht dem Konto gehört.
- **Ein Text, der einmal nicht dem Konto gehörte,** geht immer über root, beim Speichern und als Kopie. Was beim Speichern am Pfad liegt, kann inzwischen eine andere Datei
  sein, untergeschoben, um an den Inhalt zu kommen. Wem der Text beim Öffnen gehörte, merkt sich deshalb der Server (`_wasOpened`), die Seite wird nicht gefragt. Weiß er es nicht
  mehr oder lagen dort nacheinander Texte verschiedener Besitzer, gehört die Kopie root und ist nur für root lesbar.
- **Ersetzen über root:** Besitzer und Rechte stammen von genau der Datei, die ersetzt wird: bei einem Text von der, deren Inhalt mit dem Stempel übereinstimmt (ein Blick, eine
  geöffnete Datei), sonst von der, die schon beim Beginn da war. Liegt dort inzwischen eine andere oder keine mehr, oder kam erst währenddessen eine dazu, wird nichts ersetzt (`stale`, `changed`).
- **Kein sicherer Papierkorb beim Konto:** Neues geht, Ersetzen nicht (`no_own_trash`). Der von root wird dafür nie genommen.
- **Endet der Kanal mittendrin,** endet der Upload mit `account_lost`. Die alte Datei ist noch da, oder das Protokoll nennt ihren Platz im Papierkorb des Kontos
  (`replace_broken`). Beim nächsten „Als Administrator“ holt ein neuer Kanal dieses Kontos sie zurück, nie root.
- **Text öffnen:** Eine Datei des Kontos liest sein Kanal. Ist er verloren oder unklar, liest root mit der Vorsicht von `openSame`, denn Ansehen geht weiter.

### Kopieren, Verschieben, Herunterladen

- **Zwei Seiten, zwei Kanäle** (`_taker`, `_doer`): Wer am Ursprung liest und wegnimmt, und wer am Ziel anlegt, steht getrennt fest, bevor etwas geschieht. Sind es
  verschiedene, laufen die Inhalte durch GateControl. Umbenannt wird beim Verschieben nur, wenn beide Seiten dasselbe Konto oder beide root sind.
- **Wem die Kopie gehört:** In Zeile 6 dem Konto am Ziel. Die Seite sagt es bei der Auswahl des Ordners und nennt danach, wie viele den Besitzer gewechselt haben.
  Gibt es am Ziel kein solches Konto, bleibt der Besitzer wie bisher.
- **Nur was niemand untergeschoben haben kann** (`_mayOwn`): Dem Konto am Ziel gehört eine Kopie nur, wenn alles darin schon ihm gehört, oder wenn sicher ist, von wem es
  kommt. Dafür darf den Ursprungsordner, jeden kopierten Ordner darin und den Weg dorthin niemand ändern können außer root und dem Konto des Ursprungsordners (eine
  Gruppe mit Schreibrecht zählt immer als andere, auch wenn nur dieses Konto darin ist, siehe Zusatzrechte), und alles muss einem der beiden Konten gehören oder aus Ordnern kommen, die nur root ändert. Sonst
  könnte jemand in einen offenen Ordner eine fremde verschlossene Datei schieben oder einen Link legen und bekäme mit der Kopie ihren Inhalt. Alles andere legt
  root an, und jeder Besitzer bleibt.
- **Warum Herunterladen und ZIP das nicht brauchen:** Ihr Inhalt geht nur an die Person, auf dem Gerät entsteht keine Datei, die ein Konto lesen könnte.
- **Ersetzen, und der Kanal am Ziel endet:** Liegt die alte Datei dann im Papierkorb des Kontos, nennt das Protokoll ihren Platz (`replace_broken`), und das nächste „Als
  Administrator“ holt sie zurück, wie beim Hochladen.
- **Original beim Verschieben:** in den Papierkorb seiner Seite. Gibt es dort keinen, bleibt es stehen, und die Seite sagt es. Endet der Kanal
  des Ursprungs dabei, sieht root nach, ob das Original noch da ist, und die Seite meldet das. Ist es weg, steht `unclear` im Protokoll.
- **Herunterladen, Ansehen, ZIP:** Eine Datei des Kontos in seinem Ordner liest sein Kanal. Hängt sie (Pipe, Leihsperre), endet nur dieser. Im ZIP steht sie dann in
  der Liste der fehlenden Dateien.
- **Rest:** Ist der Kanal des Kontos schon verloren, liest root mit der Vorsicht von `openSame`. Tauscht das Konto in genau diesem Augenblick die Datei gegen eine Pipe,
  hängt der root-Kanal bis zur Zeitgrenze und „Als Administrator“ endet. Gelesen oder geändert wird dabei nichts. Dasselbe gilt für eine Datei, die im Ordner eines
  Kontos liegt und jemand anderem gehört: Die liest immer root.
- **Protokoll:** `by` nennt das Konto am Ziel, `from_by` das am Ursprung, wenn es ein anderes ist.

### Einzelfälle

- **Gruppe nicht erhaltbar:** Darf der Kanal die Gruppe der alten Datei nicht setzen, wird ein Text nicht gespeichert (`keeps_owner`, die Seite bietet eine Kopie
  an). Beim Ersetzen und Kopieren gilt die Hauptgruppe, und die Seite sagt es. Immer wenn die Gruppe danach eine andere ist, auch weil der Besitzer wechselt,
  dürfen Gruppe und alle anderen nur noch, was vorher beide durften (aus 0640 und 0604 wird 0600): In der neuen Gruppe können andere Personen sein, und wer in der alten war, zählt
  jetzt zu allen anderen.
- **Datei mit Rechten 000,** die dem Konto gehört: Verschieben und Löschen gehen, Lesen nicht. Die Seite rät, erst die Rechte zu ändern. root liest sie nicht.
- **Ordner von root im Papierkorb des Kontos** (von früher oder vom Konto dorthin gelegt): Das Konto kann ihn nicht leeren. Er bleibt liegen, die Seite
  nennt ihn mit `denied`. Das Aufräumen nach 30 Tagen überspringt ihn.
- **Verschieben zwischen Konten,** auch zwischen root und einem Konto: immer Kopieren über GateControl, danach kommt das Original in den Papierkorb seiner Seite.
  Die Kopie gehört dem Konto am Ziel. Das sagt die Seite vorher.
- **Neues, das root oder einem dritten Konto gehören soll,** in einem Ordner nach Zeile 6: Weg über `move()` mit `give`, wie heute.
- **Zusatzrechte (ACL)** zeigt SFTP nicht. Käme ein Konto nur ihretwegen durch, gilt Zeile 4. Dürfen andere über sie schreiben, sieht es aus wie ein Schreibrecht der
  eigenen Gruppe. Darum reicht „allein in der Gruppe“ nie, wenn Inhalte an ein anderes Konto gehen (`_mayOwn`).
- **Bekannte Grenze, Zusatzrechte beim Löschen und Umbenennen:** `shared()` verlässt sich bei einem normalen Konto und im Kanal eines Kontos weiter auf „allein in der
  Gruppe“, sonst würde bei umask 002 Gewöhnliches abgelehnt. Im schlimmsten Fall tauscht jemand, der nur über Zusatzrechte schreiben darf, genau in diesem Augenblick einen
  Ordner, und eine gleichnamige andere Datei desselben Kontos wird endgültig gelöscht oder umbenannt. Fremde Inhalte bekommt dadurch niemand, und root ist nicht betroffen.
- **Bekannte Grenze, Kopien von Dateien mit Zusatzrechten:** Die Zusatzrechte selbst gehen nicht mit. SFTP nennt bei solchen Dateien an der Stelle der Gruppenrechte die Obergrenze
  der Zusatzrechte. Die Gruppe kann an der Kopie deshalb mehr dürfen als am Original.

### Ende, Protokoll, Tests

- Alle Kanäle enden zusammen mit „Als Administrator“: beim Beenden, mit dem Zugang, beim Abmelden, beim Abriss und nach der Zeit ohne Benutzung. Ein
  unbenutzter Vorratskanal endet nach 10 Minuten, dann gilt Zeile 5.
- Jede Zeile im Protokoll nennt `as` (root oder das Konto) und bei dessen Kanal „laut Konto“. `sudo_on` und `sudo_off` bleiben je einmal, der Verlust eines Kanals
  bekommt eine eigene Zeile.
- Tests, mit beiden Arten von sudo und mit direkter Anmeldung: der Beweis aus Punkt 5 an einem laufenden Prozess, mit absichtlich anderer umask,
  Umgebung, offenen Dateien und anderem Verzeichnis davor; jede ungültige Zahl; Kanal vom Konto beendet, an jeder Anfrage; jede Zeile der Tabelle; und
  dass nichts, was das Konto ändern kann (eigene Rechte, Heimordner, Prozesse, Shell), den Weg zu root verschiebt.
- **Reihenfolge:** (1) Kanal, Beweis, `wayFor` und Anzeige, zuerst bei direkter Anmeldung. (2) Löschen, Papierkorb, Umbenennen, neue Ordner, Rechte.
  (3) Hochladen, Speichern. (4) Kopieren, Verschieben, Herunterladen. Jeder Schritt mit eigener Prüfung.

**Nachgemessen** (sudo 1.9.15 und sudo-rs 0.2.16): Beweis über `/proc/<pid>/status`, die abgelehnten Zahlen, was der Prozess von root erbt, dass
`sftp-server` auch bei `nologin` startet, dass das Konto seinen Kanal beenden kann. **Nur angenommen:** BusyBox und altes util-linux scheitern an der Probe.

## Gateways (`gatewaySsh/access.js`, `hostFiles.js`)

Nur der Weg des Kerns, nie ein Ticket des Plugins. Es gelten dieselben Regeln wie für das Terminal zum Gateway:

- **Aus, bis ein Administrator es erlaubt:** „Dateien auf Gateways erlauben“ (`gateway_ssh.files`). Ausschalten beendet die Dateien
  sofort, ein Terminal daneben bleibt.
- **Bestätigung** wie beim Terminal: neben dem Terminal gilt dessen Bestätigung, allein geöffnet ist eine eigene nötig.
- **Wer:** nur Administratoren. Über „Fernzugriff“ sagt das Plugin zusätzlich, was die Person darf (`gatewaySsh.open({ files })`).
- **Ende** mit allem, was das Terminal beendet, und nach 30 Minuten ohne Benutzung. Danach öffnet die Person den Bereich selbst wieder,
  von allein geschieht es nicht. Spätestens nach 8 Stunden ist Schluss.
- **Zählt nicht** zu „eine Sitzung je Gateway und Person“. Ein Ticket nur für Dateien wird nie ein Terminal.
- **Host-Schlüssel:** nur der gemeldete. Ein noch nicht bestätigter lässt sich hier nicht bestätigen.
- **Meldung** an die Administratoren (`gateway_ssh_started`), sobald mit einem Ticket das erste aufgeht, Terminal oder Dateien. Das andere der
  beiden steht dann nur im Protokoll (`gateway_ssh_files_started`, `gateway_ssh_terminal_started`). Es zählt, was wirklich gestartet ist.
- Nur im Browser, nicht in den Apps (auch nicht mit Version 16).
- Die Seite zeigt den Hinweis „Das ist dein Gateway …“. Dateien, die der Host-Updater des Pi ersetzt, sind markiert. Die Liste steht in
  `hostFiles.js` und muss zu `ALLOWED` in `gatecontrol-host-update` (Gateway-Repo) passen. Die Ordner von GateControl und `.ssh` samt
  Inhalt fragen beim Löschen und Umbenennen nach dem Namen. `.ssh` liegt in dem Home, das das Gerät nennt.

## Protokoll (`workspace.js _change`)

Jede Änderung hat eine Zeile: Aktion, Pfad, Größe, nie Inhalte. Geht sie nicht ganz durch, steht `code` dabei und mit `count`, wie viel
schon geschehen war. Riss die Verbindung oder endete der Zugang mittendrin, weiß niemand, ob das Gerät es noch getan hat: `unclear`. `moved` heißt: endgültig
löschen kam nur bis in den Papierkorb.
Keine Zeile gibt es nur, wenn vor der ersten Änderung abgelehnt wurde (Name vergeben, Systemordner ohne Bestätigung, kein Papierkorb …).

## Pflichten dessen, der die Seite einhängt

1. **Bindung:** `workspaceOf(req)` gibt nur einen Bereich zurück, der zu dieser Person **und** dieser Anmeldung gehört. Zusätzlich
   vergleicht `handlers()` `personOf(req)` mit `Workspace.person`.
2. **Herkunft:** Ändernde Anfragen gehen durch die CSRF-Prüfung, in den Apps durch die Prüfung des App-Tokens. Ohne sie startet `handlers()` nicht.
3. **Recht bei jeder Verbindung:** `connect()` prüft den Zugang vor und nach jedem Verbinden neu, auch nach einem Abriss.
4. **Ende:** Abmelden, gesperrtes Konto, entzogenes Recht rufen sofort `close(grund)`.
5. **Begrenzung:** eine Grenze für Anfragen je Adresse oder App-Zugang (`remoteFilesLimiter`, `remoteFilesAppLimiter`) und eine für offene Bereiche.

Beenden (`gc.remote.end`, Entzug) trifft auch ein Ticket, das gerade erst entsteht: `create()` antwortet dann `not_allowed`, ein Terminal verliert
bei `files: true` nur seine Dateien. Endet der Bereich beim Verbinden, wartet die Antwort auf nichts mehr. Ein Upload, bei dem
5 Minuten lang nichts ankommt (`limits.stall`), und ein Download, von dem 30 Minuten lang nichts abgenommen wird (`limits.stallDown`), enden von
selbst, sonst hielten sie den Bereich bis zum Ende des Tickets offen. Ein Download hat länger Zeit, weil der Weg zum Browser Megabytes auf
einmal aufnimmt und sich bei langsamer Leitung lange nicht meldet.
Bei einem Upload schickt die Seite das Teilstück erneut.

`person` und `audit` sind Pflicht, mit `sudo` auch `target` und `login` (Text oder Funktion), sonst entsteht kein `Workspace`.

## Tests

`tests/remote_files_sftp.test.js` spricht mit dem echten `sftp-server` von OpenSSH, einmal direkt und einmal durch eine
ssh2-Verbindung, dazu mit einem Gegenüber, das lügt, und mit zufällig beschädigten Antworten (fester Startwert). In der CI ist der echte Server Pflicht (`GC_TEST_SFTP=required`),
lokal wird ohne ihn übersprungen; `GC_TEST_SFTP_SERVER` nennt einen anderen Pfad.

`tests/remote_files_open.test.js` prüft das Öffnen mit einem Skript, das sudo spielt. `tests/remote_files_sudo_live.test.js`
nimmt beide echten sudo mit eigenen Testkonten (`GC_TEST_SUDO=classic,rs`, nur als root, eigener CI-Schritt; fehlt eines von beiden, ist er rot).

`tests/remote_files_admin.test.js` und `tests/e2e/scenarios/54-ssh-files-admin.js` nehmen das gespielte sudo
(`tests/helpers/fakeSudo.js`). `tests/remote_files_ticket.test.js` prüft
Ticket, Entzug, Grenzen und Protokoll mit der ganzen App, `tests/remote_files_apps.test.js` dasselbe für die Apps. Dass Dateien wirklich den Besitzer wechseln, prüft der CI-Schritt, der als root läuft.

`tests/remote_files_ops.test.js` und `remote_files_page.test.js` arbeiten in einem Temp-Ordner,
`tests/e2e/scenarios/49-ssh-files.js` bedient die Seite im Browser. **Kein Test schickt eine Lösch- oder
Umbenenn-Anfrage für einen echten Systemordner:** Der `sftp-server` läuft mit den Rechten dessen, der die Tests startet.
Dafür gibt es ein Gerät, das nur im Speicher existiert (`tests/helpers/fakeDevice.js`).
`tests/remote_files_root_live.test.js` läuft als root im eigenen CI-Schritt, mit echten
Laufwerken und bind mounts in einem Temp-Ordner und einem eigenen Mount-Namensraum.
