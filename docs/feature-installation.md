# Woran die Apps den Server erkennen (`installation`)

Eine App merkt sich Dinge zu einem Server. Die Adresse allein reicht dafür nicht: Unter derselben Adresse kann ein neu
aufgesetzter Server stehen. Deshalb sagt der Server angemeldeten Geräten, welche Installation er ist.

| Abfrage | Stelle |
|---|---|
| `GET /api/v1/client/ping` | `installation` |
| `GET /api/v1/client/permissions` | `installation` |
| `GET /api/v1/client/me/profile` | `installation`, neben `user` |

Überall derselbe Wert: 64 Zeichen `0–9a–f`, HMAC-SHA256 über den festen Text `gc-client-installation` mit dem Geheimnis der
Installation (`plugins.install_secret`). Das Geheimnis und die Kennung für den Lizenzserver stehen in keiner Antwort an die Apps.

## Wann er gleich bleibt

| Fall | Wert |
|---|---|
| Neustart, Update, andere Adresse | gleich |
| Sicherung eingespielt, auch auf einem frischen Server | der aus der Sicherung |
| Sicherung von vor dieser Version, auf demselben Server | bleibt, wie er war |
| Sicherung von vor dieser Version, auf einem frischen Server | ein neuer, obwohl es dieselben Konten sind |
| Neu aufgesetzt ohne Sicherung | ein anderer |
| Zwei Server aus derselben Sicherung | bei beiden derselbe |

Das Geheimnis entsteht beim Start des Servers, spätestens vor einer Sicherung, und steht mit den Einstellungen in ihr. Ab dieser
Version enthält es also jede Sicherung.

## Was die Apps daraus schließen

- **Sicher dieselbe Person:** nur bei gleichem Wert und gleicher Nummer, auch mit neuem Namen (umbenannt).
- **Sicher eine andere Person:** nur bei anderer Nummer und anderem Namen.
- **Alles dazwischen: fragen**, nichts senden, nichts verwerfen.

| Wert | Nummer | Name | Schluss |
|---|---|---|---|
| gleich | gleich | egal | dieselbe Person |
| gleich | andere | gleich | fragen: Die Nummer kann beim Einspielen neu vergeben sein |
| anderer | gleich | egal | fragen: Sicherung von vor dieser Version auf einem frischen Server, oder ein neu aufgesetzter |
| anderer | andere | gleich | fragen |
| egal | andere | anderer | andere Person |

Fehlt das Feld oder hat es ein anderes Format, schließt eine App nichts daraus. Dann entscheiden Nummer und Name.

## Nummern von Konten und Gruppen

Auf demselben Server zählen sie nach dem Einspielen einer Sicherung einfach weiter. Kommt die Sicherung von einem anderen Server,
beginnen neue Nummern weit oberhalb (Sekunden seit 2020, `services/backupNumbers.js`): Der andere kann nach der Sicherung noch
Konten und Gruppen angelegt haben, deren Nummern in Apps und auf Speicherzielen stehen. Vorhandene behalten ihre. „Von einem
anderen Server“ heißt: eine andere Kennung in der Datei, oder ohne Kennung niemand darin, den es heute hier gibt.

## Regeln

- Nur für Geräte mit Zugang (Schlüssel des Geräts). Eine Anmeldung im Browser bekommt das Feld nicht.
- Kann der Server es nicht lesen oder speichern, fehlt das Feld. Die Antwort ist sonst dieselbe.
- Fehlt das Feld, schließt eine App nichts daraus: Ältere Server kennen es nicht.

Code: `src/services/installation.js`, Tests: `tests/client_installation.test.js`.
