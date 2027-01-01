# MCP-Zugang für Claude in der Cloud – Vertrag

Claude in der Claude-App und in Cloud-Sitzungen benutzt den MCP-Zugang über das Internet, ohne Rechner im VPN. Grundlage ist `docs/feature-mcp.md`; hier steht, was anders ist. Vorgabe: **aus**. Solange es aus ist, ändert sich nichts, auch nicht am Webserver.

| Teil | Inhalt | Stand |
|---|---|---|
| 1 | Zugang ohne Rechner (`kind = 'cloud'`, Migration 198) und seine Regeln. Noch kein Weg, einen anzulegen, und kein Eingang | **vorhanden** |
| 2 | „Nachsehen“ je Abschnitt (`services/mcp/cloud.js`, Migration 199) und eigene Werkzeuge | **vorhanden** |
| 3 | Anmeldung (OAuth 2.1), Schlüssel, Zustimmungsseite, noch nicht erreichbar | geplant |
| 4 | Eigener Name im Webserver, Einschalten, Liste der Zugänge | geplant |
| 5 | Ändern: festgelegter Passkey, Hinweis auf der Seite der Anfrage | geplant |

## Grundsätze

1. **Keine Regel beruht allein auf einer Adresse.** Woher ein Aufruf oder eine Bestätigung kommt, kann etwas zusätzlich sperren, nie etwas erlauben.
2. **Jede Änderung bestätigt die Person**, jedes Mal neu, mit dem einen Passkey, den sie für diesen Zugang festgelegt hat.
3. Was ein Zugang ohne Rechner nicht haben kann, ist aus, **egal was gespeichert ist**.

## Regeln (Teil 1)

Ein Zugang gehört zu einer Person, nicht zu einem Rechner: `peer_id` ist leer, `kind` ist `cloud`. Je Person gibt es einen; ein neuer ersetzt den alten. Anlegen: `accesses.addCloud`, erst nachdem die Person mit genau diesem Passkey bestätigt hat.

- **Bereiche** (`stage.CLOUD`): `outward`, `devices` und `home` stehen auf „Fragen“ oder „Aus“. Alle anderen sind aus. `accesses.areasOf` geht dafür immer durch `stage.cloudAreas`, auch wenn in der Tabelle etwas anderes steht. Wer einen anderen Wert schickt, bekommt `invalid`.
- **„Allein“ gibt es nicht**, auch nicht für gelockerte Funktionen.
- **Kein Zugriff auf Zeit und nichts Persönliches**: `grants.start` lehnt ab, `grants.live` ist immer leer.
- Was zu ist, wird abgelehnt, **bevor** die Funktion etwas nachsieht (`requests.prepared`).
- **Bestätigen** (`requests.passkeyFor`, `reauth.begin` mit `passkey`): nur der festgelegte Passkey, kein anderer der Person und kein Code der 2FA-App. Fehlt er, heißt es `other_passkey`. Das gilt auch für jede Lockerung. Nimmt die Person selbst etwas zurück, gilt jeder Faktor, der hier zählt; das geht auch, wenn der Zugang oder der Bereich aus ist.
- „Von diesem Rechner aus nicht“ (`same_computer`) entfällt, denn es gibt keinen. An seine Stelle tritt der festgelegte Passkey.

## Nachsehen (Teil 2)

Der Bereich `read` bleibt für diesen Zugang aus. An seine Stelle treten fünf Abschnitte, die die Person einzeln erlaubt (`sees` am Zugang):

| `sees` | Inhalt |
|---|---|
| `state` | Zustand und Störungen: Auslastung, Updates, Sicherungen, Warnungen und Fehler der Protokolle |
| `addresses` | Webadressen, Domains und Zertifikate |
| `devices` | Geräte, Gateways und Verbünde |
| `home` | Heimnetz: Adressvergabe, Internet, Notleitung, Funk |
| `plugins` | welche Plugins es gibt und ob sie laufen |

- **Von Hand zugeordnet** (`cloud.SECTIONS`). Eine neue Funktion im Verzeichnis gibt es hier erst, wenn jemand sie einträgt. Personen, Anmeldung, Schutz, Schlüssel, Speicherziele, Orte, Kameras und die Einstellungen von Plugins stehen in keinem Abschnitt.
- **Weniger in den Antworten** (`cloud.trim`): Wer eine Webadresse öffnen darf, die Adresse des Servers im Internet, Standorte, Sensoren und Lampen fehlen. Störungen nennen die Webadresse nur, wenn auch `addresses` erlaubt ist.
- **Wer gerade online ist**, fehlt bei allen Geräten, die einer Person gehören, auch bei denen der Person selbst.
- **Protokolltexte** durchlaufen dieselben Filter wie im VPN. Ein Name, der im Satz steht, bleibt stehen.
- Höchstens 200 Abfragen je Stunde (im VPN 600).
- Ein Abschnitt kommt nur mit dem festgelegten Passkey dazu und geht ohne Bestätigung weg.
- **Werkzeuge:** ohne `gc_web_address`, mit eigener Anleitung für das Modell. `gc_find` und `gc_describe` nennen nur, was es für diesen Zugang gibt.

## Ende

Nach 30 Tagen (`expires_at`; ohne Zeitpunkt gilt er als abgelaufen), bei jeder Änderung an der Anmeldung der Person, mit „Alles stoppen“, nach dem Einspielen einer Sicherung und wenn ihn jemand ausschaltet.

**Aus bleibt aus:** Kein Schalter und kein „Wieder erlauben“ bringt ihn zurück. Die Person verbindet Claude neu. Offene Anfragen verfallen mit ihm.

Das gilt auch für die kurze Zeit, bis er nach einer geänderten Anmeldung oder nach Ablauf ausgeschaltet ist: Lockern geht dann nicht mehr. Solange alles gestoppt ist, entsteht kein neuer. Ersetzt ein neuer den alten, verfallen dessen Anfragen.

Die Tabelle `mcp_accesses` steht in keiner Sicherung und in keiner Kopie vor einer Migration.
