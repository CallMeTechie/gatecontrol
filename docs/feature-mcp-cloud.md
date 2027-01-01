# MCP-Zugang für Claude in der Cloud – Vertrag

Claude in der Claude-App und in Cloud-Sitzungen benutzt den MCP-Zugang über das Internet, ohne Rechner im VPN. Grundlage ist `docs/feature-mcp.md`; hier steht, was anders ist. Vorgabe: **aus**. Solange es aus ist, ändert sich nichts, auch nicht am Webserver.

| Teil | Inhalt | Stand |
|---|---|---|
| 1 | Zugang ohne Rechner (`kind = 'cloud'`, Migration 198) und seine Regeln. Noch kein Weg, einen anzulegen, und kein Eingang | **vorhanden** |
| 2 | „Nachsehen“ je Bereich | geplant |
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

## Ende

Nach 30 Tagen (`expires_at`; ohne Zeitpunkt gilt er als abgelaufen), bei jeder Änderung an der Anmeldung der Person, mit „Alles stoppen“, nach dem Einspielen einer Sicherung und wenn ihn jemand ausschaltet.

**Aus bleibt aus:** Kein Schalter und kein „Wieder erlauben“ bringt ihn zurück. Die Person verbindet Claude neu. Offene Anfragen verfallen mit ihm.

Das gilt auch für die kurze Zeit, bis er nach einer geänderten Anmeldung oder nach Ablauf ausgeschaltet ist: Lockern geht dann nicht mehr. Solange alles gestoppt ist, entsteht kein neuer. Ersetzt ein neuer den alten, verfallen dessen Anfragen.

Die Tabelle `mcp_accesses` steht in keiner Sicherung und in keiner Kopie vor einer Migration.
