# Schlüssel für den VPN-Dienst auf einem Windows-PC

Der VPN-Dienst eines Windows-PCs holt die Konfiguration seines VPN und die Richtlinie selbst. Dafür gibt es einen eigenen,
engen Schlüssel neben dem Zugang der App (`services/serviceKeys.js`, Tabelle `client_service_keys`). Die Apps können ihn
abrufen, benutzt wird er erst mit dem Dienst.

## Was er öffnet

Nur `GET`, nur genau diese Pfade unter `/api/v1/client`:

| Pfad | Antwort |
|---|---|
| `/config`, `/config/check` | wie für die App |
| `/policy` | wie für die App |
| `/peer-info` | nur `{ ok, enabled }`; `enabled` heißt: an und nicht abgelaufen |
| `/update/check` | wie für die App |

Alles andere antwortet 403. Der Schlüssel (`gcs_…`) gilt nur in der Kopfzeile `X-API-Token`. Er nennt das Gerät; ein
mitgeschicktes `peerId` muss passen.

## Woran er hängt

- **Am Zugang der App.** Jede Anfrage wird gegen ihn geprüft: gelöscht oder abgelaufen 401, Konto oder Gerät aus 503, Recht
  entzogen 403.
- **Am PC**, wenn die Gerätebindung eingeschaltet ist. Der Fingerabdruck wird nur verglichen. Binden kann nur die App, bis
  dahin antwortet der Server 403.
- Angaben zum Gerät (Version, Plattform, Beschreibung, Haushaltsgerät) kommen nur von der App. Die Grenze der Anfragen wird
  getrennt gezählt.

## Abrufen, austauschen, widerrufen

- `POST /api/v1/client/service-key` mit dem Zugang der App → `{ ok, key }`, höchstens fünfmal am Tag. `serviceKey: true` in
  `GET /client/permissions` sagt, dass es geht.
- Der alte Schlüssel gilt, bis der neue zum ersten Mal benutzt wurde. Ein unbenutzter verfällt nach 24 Stunden.
- `DELETE /api/v1/tokens/:id/service-key` beendet alle Schlüssel des Geräts, nur in einer Sitzung der Verwaltung. Der Zugang
  der App bleibt.
- Im Protokoll stehen `token_service_key_issued`, `_used` (zum ersten Mal), `_replaced` und `_revoked`, nie der Schlüssel.
- In keiner Sicherung. Nach einer Wiederherstellung holt die App einen neuen.
