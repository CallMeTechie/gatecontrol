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
| Sicherung von vor der ersten Abfrage, auf demselben Server | bleibt, wie er war |
| Sicherung von vor der ersten Abfrage, auf einem frischen Server | ein neuer |
| Neu aufgesetzt ohne Sicherung | ein anderer |
| Zwei Server aus derselben Sicherung | bei beiden derselbe |

Das Geheimnis entsteht bei der ersten Nutzung und steht mit den Einstellungen in der Sicherung.

## Regeln

- Nur für Geräte mit Zugang (Schlüssel des Geräts). Eine Anmeldung im Browser bekommt das Feld nicht.
- Kann der Server es nicht lesen oder speichern, fehlt das Feld. Die Antwort ist sonst dieselbe.
- Fehlt das Feld, schließt eine App nichts daraus: Ältere Server kennen es nicht.

Code: `src/services/installation.js`, Tests: `tests/client_installation.test.js`.
