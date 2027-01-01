# Zwei Gateways, ein Heimnetz: Welche Einstellungen gelten zu Hause?

Code: `src/services/homeChoice.js`, Seite `public/js/gateway-home.js` (Reiter „DNS-Filter“), Tests
`tests/home_choice.test.js`, Browser `tests/e2e/scenarios/42-home-choice.js`.

Der DNS-Filter und die Zuordnung der Geräte (Person, Gast) gelten für alle Gateways eines
Heimnetzes. Kommen zwei Gateways zum ersten Mal zusammen und sind beide schon eingerichtet, aber
verschieden, gewinnt keiner von selbst: Jedes behält seinen Stand, bis eine Person wählt.

| Fall | Was geschieht |
|---|---|
| An einem wurde der Filter nie gespeichert, oder beide bedeuten dasselbe | übernehmen ohne Frage |
| Filter verschieden | Frage. Ohne Antwort wird zwischen ihnen nichts abgeglichen |
| Dasselbe Gerät gehört verschiedenen Personen, oder ist nur auf einer Seite Gast | Frage für diese Geräte. Der Rest der Geräteliste wird wie bisher zusammengeführt |
| Waren schon einmal gleich (`agreed`), auch nach einer Trennung | keine Frage, die letzte Änderung gilt für alle |
| … und mehrere wurden während der Trennung für sich geändert | Frage |
| Eines davon wurde inzwischen in einem anderen Heimnetz mit einem Fremden gleich gemacht | Frage, wenn etwas abweicht |
| Ein drittes Gateway kommt dazu | Die ersten beiden sind eine Seite |

- **Hinweis** an jedem der Gateways und einmal eine Mitteilung (`home_choice`).
- **Auswahl:** zeigt nur, was verschieden ist, nichts ist vorgewählt. Danach steht da, was am
  anderen Gateway wegfällt oder sich öffnet, auch für Personen und Geräte, die danach einem
  anderen Profil folgen. Hat am gewählten Gateway niemand über ein Gerät entschieden, gilt die
  letzte Entscheidung der anderen; die Liste nennt sie. `POST /gateways/:id/dns/home-choice { digest }` gilt
  nur für den Stand, den die Person gesehen hat (`409 choice_changed`).
- **Speichern vor der Antwort:** `409 home_choice` mit dem, was die anderen verlieren. Bestätigt
  die Person (`?home=<digest>`), ist das die Antwort.
- **Zurückholen:** Der ersetzte Stand bleibt eine Woche
  (`POST /gateways/:id/dns/home-choice/restore { side, at }`). Dafür wird der bisherige aufgehoben.
  Das geht nur, solange das Heimnetz dasselbe ist und alle gleich eingestellt sind, auch wenn das
  ersetzte Gateway gelöscht wurde.
- **Gerät bearbeiten, solange gefragt wird:** Person oder Gast zu setzen beantwortet die Frage für
  dieses Gerät. Alles andere, etwa der Name, ändert an den anderen Gateways nur genau dieses Feld.
- **Probe:** Läuft eine Änderung am Filter auf Probe, endet sie zuerst (`409 choice_trial`).
- **Wer:** nur eine angemeldete Person aus der Verwaltung. Claude Code kann es nicht
  (`catalog/exceptions.js`); seine Filter-Funktionen antworten so lange `home_choice`.
- **Gateway löschen:** Geräte, die direkt in einem Profil stehen, bleiben dort
  (`homeDns.keepDevices()`, auch im ersetzten Stand). Kennt nur das gelöschte Gateway ein Gerät,
  übernimmt ein verbleibendes den Eintrag mit Name und Person, als noch nicht gesehen. Sieht es das
  Gerät später, gilt das Profil sofort.
- **Nicht dabei:** Haus-Failover und Notleitung gleichen sich nicht ab. Vergeben zwei Gateways
  Adressen: `docs/feature-home-dhcp.md`.

## Aus einer Sicherung

Beim Einspielen einer Sicherung wählt eine Person für jedes Heimnetz „So lassen, wie es heute ist“
(Vorgabe) oder „Aus der Sicherung“ (`services/backupHome.js`). Dann steht der Stand von heute eine
Woche lang als ersetzter Stand hier, und „Zurückholen“ geht wie nach einer Wahl. `compare()` sagt
vorher, was sich ändert, `keepNow()` hebt auf, was gilt. Ob der Werbefilter an ist, kommt nie aus
der Sicherung.
