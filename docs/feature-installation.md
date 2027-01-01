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

| Wert | Person | Was noch wartet |
|---|---|---|
| gleich | gleiche Nummer | dieselbe Person, auch mit anderem Namen (umbenannt) |
| gleich | andere Nummer | gehört einer anderen Person |
| anderer | Nummer und Name gleich | unklar: **fragen**, nicht verwerfen. Vorher nichts senden, nichts löschen |
| anderer | Nummer oder Name anders | gehört einer anderen Person |
| fehlt oder anderes Format | | nichts daraus schließen; Nummer und Name entscheiden |

Die dritte Zeile ist die Sicherung von vor dieser Version auf einem frischen Server.

## Regeln

- Nur für Geräte mit Zugang (Schlüssel des Geräts). Eine Anmeldung im Browser bekommt das Feld nicht.
- Kann der Server es nicht lesen oder speichern, fehlt das Feld. Die Antwort ist sonst dieselbe.
- Fehlt das Feld, schließt eine App nichts daraus: Ältere Server kennen es nicht.

Code: `src/services/installation.js`, Tests: `tests/client_installation.test.js`.
