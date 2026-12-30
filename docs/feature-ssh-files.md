# Dateien in SSH-Sitzungen (Vertrag)

Dateibereich zu den SSH-Geräten von „Fernzugriff“ und zu den Gateways mit Fernwartung: ansehen, hoch- und
herunterladen, neuer Ordner, umbenennen, Papierkorb. Dieses Dokument hält fest, was gelten muss, und wächst mit den
Teilen. **Stand: nur der SFTP-Client (`sftp.js`), noch ohne Aufrufer.** Für niemanden sichtbar oder erreichbar.

## Bausteine

| Datei | Aufgabe | Stand |
|---|---|---|
| `src/services/remote/files/sftp.js` | SFTP Version 3 auf einem beliebigen Kanal | da |
| Öffnen des Kanals | Subsystem `sftp`, als Administrator über `sudo` | folgt |
| Dateivorgänge, Papierkorb, Übertragung in Stücken | | folgt |
| Ticketart `files`, Webseite, Protokoll | nach dem Umbau von `sessions.js` („Zugang entzogen beendet Sitzungen“) | folgt |
| Recht, Hauptschalter, Knöpfe | Plugin „Fernzugriff“ | folgt |
| Gateways | Kern-Weg `gatewaySsh/access.js` | folgt |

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

ssh2 ist trotzdem **genau festgelegt** (`1.17.0`), weil Anmeldung und Kanäle daran hängen. Vor dem Anheben müssen
`tests/remote_files_sftp.test.js` und die Tests des Terminals grün sein.

## Der Client (`sftp.js`)

`Sftp.open(stream, { timeoutMs, head })` → Client. `head`: Bytes, die schon gelesen wurden. Alle Fehler sind `SftpError`
mit `code`: `eof`, `not_found`, `denied`, `failure`, `unsupported`, `closed`, `timeout`, `protocol`, `invalid` oder der
Grund aus `close(grund)`.

- Pfade als Text oder `Buffer`, höchstens 4096 Bytes, ohne NUL.
- `openFile(pfad, 'create', modus)` legt nur neu an und folgt keinem Link. `rename` ersetzt nie, `replace` tut es.
- Besitzer und Rechte einer offenen Datei über `fsetstat(handle)`, nicht über den Pfad.
- `list` folgt keinem Link und meldet mit `more`, wenn es mehr als 20.000 Einträge gibt.
- `contents` liest bis zum wirklichen Ende (`/proc` meldet Größe 0). `writeAll` ist erst fertig, wenn das Gerät jeden
  Block bestätigt hat.

**Die Gegenseite gilt als nicht vertrauenswürdig.** Paket höchstens 256 KiB + 1 KiB, jedes Feld nur innerhalb seines
Pakets, Anzahlen gegen die vorhandenen Bytes geprüft, Antworten nur auf offene Anfragen, höchstens 64 Anfragen zugleich,
jede mit Zeitgrenze. Ein Eintrag mit `/` im Namen wird abgewiesen. Jeder Verstoß beendet den Client mit `protocol`.

## Tests

`tests/remote_files_sftp.test.js` spricht mit dem echten `sftp-server` von OpenSSH, einmal direkt und einmal durch eine
ssh2-Verbindung, dazu mit einem Gegenüber, das lügt. In der CI ist der echte Server Pflicht (`GC_TEST_SFTP=required`),
lokal wird ohne ihn übersprungen; `GC_TEST_SFTP_SERVER` nennt einen anderen Pfad.
