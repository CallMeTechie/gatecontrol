# Heimnetz aus einer Sicherung

Eine Sicherung enthält die Einstellungen im Heimnetz (`services/backupHome.js`, `data.home`): Werbefilter,
Geräte, Adressvergabe, Haus-Failover und Notleitung je Gateway. Personen, Gateways und Geräte stehen mit
Benutzername, Name und MAC-Adresse drin, nicht mit Nummern.

**Nie drin:** Passwörter und Schlüssel, Zertifikate, vergebene Adressen, Messwerte, wer online ist, Pausen und
Extrazeit. Die Adresse eines eigenen DNS-Anbieters steht verschlüsselt drin. Läuft eine Probe, zählt der Wert
von vorher.

## Grundsatz

Eine Sicherung schaltet im Heimnetz nichts ein oder aus.

| Teil | Gateway gibt es heute | Gateway ist neu |
|---|---|---|
| Werbefilter, Geräte | wie heute; gewählt: sofort wie in der Sicherung, eine Woche zurückholbar ([feature-home-choice.md](feature-home-choice.md)) | aus der Sicherung, Filter aus |
| Adressvergabe, Haus-Failover, Notleitung | wie heute; gewählt: liegt am Gateway zur Entscheidung bereit | liegt bereit, alles aus |

Gewählt wird je Heimnetz in der Vorschau (`POST /settings/restore`, Feld `homes` mit `key` und `digest` aus
`summary.home_choice`). Hat sich dort seit der Vorschau etwas geändert, wird nichts eingespielt
(`409 home_changed`). Der `digest` umfasst das
Gezeigte, den Inhalt der Datei und den heutigen Stand.

Gewählt gilt es nur für die Gateways, die in der Vorschau genannt waren:

* Waren sie in der Datei verschieden eingestellt, bekommt jedes seinen Stand von damals. Danach fragt
  GateControl, welcher gilt.
* Ist heute offen, welcher Filter gilt, nennt die Vorschau, was jede Seite verliert. Zurückholen lässt sich jede.
* Bringt die Datei getrennte Gateways wieder zusammen, folgt keines dem anderen von selbst.
* Der Filter bleibt auf jedem Gateway an oder aus wie heute.

Offene Fragen zum Heimnetz (`home_choice`, `home_from_backup`, `dhcp_nobody`, `dhcp_twice`) stehen nicht in
der Datei und werden aus älteren nicht übernommen.

## Entscheiden am Gateway

`services/homeFromBackup.js`, Karte „Aus der Sicherung vom …“ im Reiter „Notleitung & DHCP“, nur in einer
Sitzung der Verwaltung:

* `GET /gateways/:id/from-backup` → `{ from: { at, parts: [{ kind, changes, was_on, runs, cannot?, trial? }] } }`
* `POST /gateways/:id/from-backup/:kind` (`dhcp`, `house`, `uplink`) übernimmt, mit denselben Prüfungen wie von Hand
* `DELETE /gateways/:id/from-backup/:kind` verwirft

Beide schicken den `digest` des Gezeigten mit. Weicht er ab, passiert nichts (`409 shown_changed`).

Passt etwas nicht mehr, steht es in `cannot` und lässt sich nicht übernehmen (`409 cannot`): `other_gateway`,
`not_seen`, `other_net`, `gateway_gone`, `not_in_home`, `on_backup_line`, `refused`.

Die Notleitung läuft auf Probe ([feature-net-trial.md](feature-net-trial.md)), solange sie eingeschaltet ist:
Router und Adresse. Prüfabstand und Datenmenge gelten sofort und bleiben auch nach dem Zurückstellen.
Adressvergabe und Haus-Failover nicht: Geräte behalten eine Adresse viele Stunden, das Zurückstellen auf dem
Server holt sie nicht zurück. Der Partner des Ausfallschutzes wird nur genannt.
