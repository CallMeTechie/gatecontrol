# KI-Assistent, Stufe 3: Beobachten, vorschlagen, Aufträge – Vertrag des Serverteils

Status: **Serverteil**, nach dem Update steht alles auf „Aus“. Baut auf `docs/feature-ki-assistent.md` (Stufe 1) und
`docs/feature-ki-assistent-plaene.md` (Stufe 2) auf; beides gilt unverändert weiter. Die Oberfläche baut auf diesem Vertrag auf.

GateControl sieht von selbst nach, was es schon weiß, bündelt es zu **Beobachtungen**, erklärt sie und legt, wo eine von fünf
Aktionen passt, einen **Plan** vor. Ausgeführt wird weiterhin nur nach Freigabe durch einen Menschen (Stufe 2).

Code: `src/services/assistant/watch/`, `src/services/assistant/plans/suggest.js`, `src/routes/api/assistantWatch.js`, Migration 182. Tests: `tests/assistant_watch_*.test.js`.

## Grundsätze

- **Feste Regeln entscheiden, nicht die KI.** Ob etwas auffällt, welche Aktion passt und für welches Ziel, steht in der Regel. Die KI schreibt höchstens eine Erklärung.
- **Personen werden nie beobachtet**, auch nicht im Auftrag und auch nicht ohne KI. Anwesenheit, VPN-Nutzung, Kindergeräte, aufgerufene Seiten, Hausalarm, Kameras, Mails, Chats und Tresor sind keine Quelle.
- **Eigener Akteur:** Die Automatik hat kein Konto. Sie darf lesen, was eingeschaltet ist, und Pläne vorlegen. `policy.suggest()` ist ihr einziger Weg, getrennt von `policy.decide()` für Menschen.
- **Eigene Grenzen** für offene Vorschläge, Schritte am Tag und Budget. Die Automatik nimmt Menschen nichts weg und umgekehrt.
- **Ist alles aus**, gibt es keine Einträge, keine Mitteilungen und keine KI-Anfragen; der Takt liest einmal in der Minute die Einstellungen und hört auf.

## Feature-Erkennung

`GET /api/v1/assistant` hat ab dieser Version `watch` (fehlt das Feld: Server ohne Beobachtungen, alles Folgende weglassen):

```json
"watch": { "version": 1, "enabled": true, "stopped": false, "warming": false, "open": 3, "orders": { "enabled": true, "active": 2, "max": 20 }, "flood": null, "hasData": true }
```

`enabled`: ein Bereich, die Aufträge oder der Wochenbericht sind an und der Assistent ist es auch. `warming`: Anlaufzeit nach dem Start. `flood`: `null` oder `{ since, count }`.
`pageState()` (Seitenaufbau, `locals.assistant`) hat zusätzlich `openObservations`, solange die Überwachung an ist. Für Administratoren hat es
immer `hasWatchData: true|false`, auch bei ausgeschaltetem Assistenten oder ausgeschalteter Überwachung: Es gibt Beobachtungen, Aufträge **oder** Wochenberichte, „Freigaben“ bleibt dafür
erreichbar. `GET /api/v1/assistant` hat dasselbe als `watch.hasData`. `openPlans` zählt weiter **alle** offenen Pläne, auch die vorgeschlagenen.

**Lesen und Löschen gehen immer**, auch wenn Assistent, Überwachung, `orders` oder `report` aus sind oder der Not-Aus an ist: alle `GET`, `DELETE /orders/:id`, `DELETE /reports/:id`, `POST /orders/:id/pause`, `/done`, `/mute`, `/unmute`.

Im allgemeinen Strom `/api/v1/events` gibt es `assistant_observation` mit `{ id, state }` und `assistant_order` mit `{ id, state }`.

## Ablauf

1. **Lesen.** Jede Minute das Protokoll (`activity_log`) ab einem gespeicherten Lesezeiger, in Scheiben, dazu alle zwei Minuten der jetzige Stand aus denselben Quellen wie die Probleme auf dem Dashboard (Zertifikate, Sicherungen, Gateways) sowie Zigbee-Diagnose, Internetausfälle, Laufwerke und Speicherziele. Kein Gateway wird dafür gefragt.
2. **Abwarten.** Je Regel, siehe unten. Ist es vorher vorbei: „von selbst gelöst“, ohne Mitteilung und ohne KI.
   Ein Zertifikat, das gerade neu angefordert ist, gilt solange als „unbekannt“.
3. **Bündeln.** Gleiche Regel, gleiche Stelle: eine Beobachtung mit Zähler. Was an einem Gateway hängt, das gerade weg ist, zählt bei diesem mit (`attached`) und wird keine eigene Beobachtung.
4. **Vorschlagen**, wenn der Bereich auf „Auch vorschlagen“ steht, die Regel eine Aktion hat und die Vorprüfung besteht.
5. **Erklären** mit KI, nur bei erlaubter KI-Hilfe und wenn mehrere Spuren zusammenkommen.
6. **Melden**, siehe Mitteilungen.

| Fall | Was gilt |
|---|---|
| Einschalten | Der Lesezeiger steht am Ende des Protokolls. Vergangenes löst nichts aus, ein jetzt noch bestehendes Problem schon |
| Neustart | Lesezeiger, Wartezeiten und Zähler sind gespeichert. In den ersten 15 Minuten kein Urteil. Ausfälle von Gateways, die in den 15 Minuten nach einem Start gemeldet werden, zählen nicht |
| Eigene Einträge | Alles mit `source: "assistant"` oder `details.actor: "assistant"` löst nie etwas aus |
| Großer Rückstand | Scheiben von wenigen Millisekunden Arbeit mit Pause dazwischen (`pace.js`, begrenzt nach Zeit, nicht nach Zahl; gilt auch für Regeln, Speichern, Vorschläge und Listen), der Zeiger wird je Scheibe zusammen mit dem Ergebnis gespeichert |
| Uhrsprung über 5 Minuten | wie ein Neustart: 15 Minuten kein Urteil, Wartezeiten beginnen neu, Zeiten in der Zukunft gelten als jetzt |
| Quelle nicht lesbar | gilt als „unbekannt“, nie als „gelöst“ |
| Dieselbe Sache kommt wieder | innerhalb von 7 Tagen zur alten Beobachtung (`episodes`). Ab dem dritten Mal `again: true`, dann ohne Abwarten |
| Meldungsflut | Ab 30 verschiedenen Meldungen (Art und Stelle) in 10 Minuten, gezählt werden dabei auch Störungen von Weiterleitungen, DNS-Filter und Funk: `flood`. Vorschläge und KI pausieren, eine einzige Mitteilung, was währenddessen dazukommt, wartet auf das Ende. Vorbei nach 10 ruhigen Minuten |
| Sicherung eingespielt | Alles „Aus“, offene Beobachtungen geschlossen (`restored`), Aufträge pausiert (`restored`), Stummschaltungen einzelner Stellen und gemerkte Ablehnungen gelöscht, weil Nummern jetzt anderes bedeuten können |

## Die Regeln

`rule` → Bereich (`area`):

| `rule` | Bereich | Auslöser | Abwarten | Gelöst, wenn | Vorschlag | KI |
|---|---|---|---|---|---|---|
| `cert` | `certs` | öffentliches Zertifikat einer Route: gescheitert, angehalten oder unter 14 Tagen gültig | gescheitert 60 Min., sonst 10 Min. | gültig und mindestens 14 Tage | `cert_retry`, nur nach bestandener DNS-Vorprüfung | nie |
| `gateway_update` | `gateways` | Update gescheitert, einmal je Update | 10 Min. | neue Version läuft oder Hinweis geschlossen | – | nie |
| `gateway` | `gateways` | dritter Ausfall in 7 Tagen, gemeldete Schwankung, oder 30 Min. am Stück weg | – | 7 Tage ohne Ausfall; bei „weg“: wieder da | `selftest_run`, wenn es wieder da ist | ja (`gateways`) |
| `zigbee` | `zigbee` | Befund „Gerät weg“ oder „täglich zur selben Zeit weg“ der Diagnose; eine Beobachtung je Gateway, sie nennt die Geräte | 60 Min. | Befund weg | `zigbee_channel` ab 3 Geräten und nur, wenn GateControl selbst einen besseren Kanal nennt, sonst `zigbee_check` | ja (`zigbee`), ab 2 Geräten |
| `backup` | `backups` | letzte Sicherung unvollständig, gescheitert oder überfällig (doppelter Abstand); externes Ziel gescheitert | 30 Min., externes Ziel 60 Min. | nächste vollständige Sicherung bzw. Ziel wieder gut | `backup_create` für die eigene Sicherung, wenn Platz da ist | nie |
| `storage` | `backups` | Speicherziel 15 Min. nicht erreichbar | enthalten | Ziel wieder da | – | nie |
| `disk` | `backups` | Laufwerk des Servers oder eines Gateways über der eingestellten Schwelle (ohne Schwelle: 90 %; dieselbe Schwelle für Server und Gateways) oder nach dem Verlauf in höchstens 14 Tagen voll | 60 Min. | 5 Punkte darunter | – | nie |
| `internet` | `internet` | mindestens 3 Ausfälle in 24 Stunden, oder an 4 von 7 Tagen zur selben Zeit | – | 24 Stunden ohne Auslöser | – | ja (`gateways`) |
| `device` | `devices` | „Neues Gerät im Netz“: nur Zahl, Zeit und Gateway | 10 Min. | zugeordnet oder nach 7 Tagen | – | nie |

Ein einzelner kurzer Internetausfall steht gleich unter „von selbst gelöst“, außer er ist schon über 7 Tage her. Jede Regel hat eine Stufe `level` 1 bis 3; daran misst sich „wird es schlimmer“.
Fehlt eine Quelle oder kommt ein Ereignis nie vor, bleibt die Regel still.

Gelesene Ereignisse: `system_start`, `gateway_down`, `gateway_offline`, `gateway_alive`, `gateway_recovered`, `gateway_flap_warning`, `autobackup_failed`, `inet_outage`,
`netwatch_new_device`. `gateway_flap_warning` zählt je Gateway höchstens einmal in der Stunde. Alles andere kommt aus dem jetzigen Stand, nicht aus dem Protokoll.
Meldungen von außen (Anmeldungen, WAF, Sperren) sind keine Quelle.

## Vorschläge

Nur fünf Aktionen: `selftest_run`, `zigbee_check`, `backup_create`, `cert_retry`, `zigbee_channel` (`policy.SUGGESTED`). Aktion und Ziel kommen immer aus der Regel.

- Voraussetzung: Bereich hier auf `suggest` **und** der Aktionsbereich aus Stufe 2 auf `ask`. Sonst nennt `planNote` den Grund.
- Der Plan ist ein gewöhnlicher Plan aus Stufe 2 mit `trigger: "watch"`, einem Schritt und `requestedBy: { name: "KI-Assistent", self: false, assistant: true }` (angefordert oder neu vorgelegt: der Name des Menschen, ohne `assistant`). Neu an **jedem** Plan ist
  `origin`: `null` oder `{ "observationId": "obs_…", "text": { text, spans } }` (Text, warum er vorgelegt wurde; die Beobachtung kann inzwischen gelöscht sein).
- **Freigabe immer mit erneuter Bestätigung** (`needsConfirm: true`), auch wenn ein Mensch den Plan angefordert oder neu vorgelegt hat.
- Höchstens `maxOpen` offene Vorschläge von selbst. Sie zählen nicht zu den 5 und 20 der Menschen, und deren Pläne nicht hierher. Das Tageslimit (`perDay`) gilt je Auslöser getrennt.
- Löst sich das Problem, wird der offene Plan zurückgezogen: `canceled`, `result.code: "resolved"`. Ein laufender Plan läuft zu Ende.
- Einmal abgelehnt: erst wieder, wenn etwas Neues passiert (neue Episode oder höhere Stufe). Zweimal: 30 Tage Pause für diese Aktion an dieser Stelle. Abgelaufen: kein neuer Plan von selbst. Anfordern kann ihn ein Mensch jederzeit.
- Nach einem fertigen Plan ist die Beobachtung `done` (`plan`). Nach der Prüffrist (24 Stunden, Zigbee-Kanal 3 Tage) sieht der Server nach: Besteht das Problem noch, ist sie wieder `open`.
- Inhaltliche Sperren aus Stufe 2 gelten gemeinsam für alle: eine Sicherung am Tag, ein Zertifikat je Domain in 24 Stunden.

## API

Basis `/api/v1/assistant/watch`. **Nur angemeldete Administrator-Sitzung**; API-Tokens bekommen 403, `POST`, `PUT`, `DELETE` brauchen `X-CSRF-Token`.
Fehler: `{ ok: false, code, error, … }`, `error` ist übersetzt (`assistant.watch.api.<code>`). Alle Administratoren sehen dasselbe.

| Weg | Wirkung |
|---|---|
| `GET /observations?state=open\|done\|self\|mute&limit=50` | `{ observations: [Beobachtung], counts: { open, done, self, mute } }`, neueste zuerst |
| `GET /observations/:id` | `{ observation }` |
| `POST /observations/:id/done` `{ rev }` | „Ist erledigt“. Bleibt zu, bis es weg war und wiederkommt oder schlimmer wird. Ein offener Plan wird zurückgezogen |
| `POST /observations/:id/mute` `{ rev, scope: "this" \| "rule" }` | „Nur diese Sache, 30 Tage“ / „Solche Beobachtungen nie“. Ein offener Plan wird zurückgezogen |
| `POST /observations/:id/unmute` | „Wieder melden“; hebt auch eine Stummschaltung der ganzen Regel auf |
| `POST /observations/:id/plan` `{ rev }` | Plan anfordern. **201** `{ observation, plan }`. Der Plan gehört dann der anfordernden Person (`requestedBy`) und zählt zu ihren offenen Plänen |
| `POST /observations/:id/explain` | „Jetzt erneut versuchen“, nur bei `explanation.state: "retry"` oder `"failed"`. **202** `{ observation }` |
| `GET /observations/:id/sent` | „Was wurde gesendet?“: `{ at, providerName, model, costCents, estimated, instructions, text, mapping: [ { placeholder, original } ] }` |
| `GET /settings`, `PUT /settings` | siehe Einstellungen |
| `POST /unmute-rule` `{ rule }` | „Solche Beobachtungen nie“ zurücknehmen. Antwort wie `GET /settings` |
| `GET /orders` | `{ orders: [Auftrag], max }`, ohne Entwürfe |
| `GET /orders/:id` | `{ order }`, auch ein Entwurf (nur für die Person, die gefragt hat) |
| `POST /orders/:id/confirm` `{ digest }` | Entwurf der KI anlegen, nur die Person, die gefragt hat. **201** `{ order }`. Von Hand lässt sich kein Auftrag anlegen: Er entsteht nur aus dem Gespräch und diesem Knopf |
| `POST /orders/:id/pause`, `/resume`, `/take` | pausieren, fortsetzen, übernehmen (Mitteilungen gehen dann an mich): `{ order }` |
| `DELETE /orders/:id` | löschen, auch „Verwerfen“ eines Entwurfs: `{}` |
| `GET /reports?limit=26` | `{ reports: [Wochenbericht] }`, neueste zuerst, jeder vollständig |
| `GET /reports/:id` | `{ report }`; `:id` ist `2026-W52` |
| `DELETE /reports/:id` | löschen: `{}` |

Not-Aus und Aufheben bleiben `POST /plans/stop-all` und `POST /plans/resume` (Stufe 2). Der Knopf gilt jetzt für alles.

| HTTP | `code` | Bedeutung |
|---|---|---|
| 400 | `invalid` | Eingabe falsch (`field`) |
| 404 | `not_found` | gibt es nicht (oder ein fremder Entwurf) |
| 409 | `closed` | passt nicht zum jetzigen Zustand (`state`) |
| 409 | `changed` | die Beobachtung sieht nicht mehr so aus wie gezeigt (`rev` passt nicht oder fehlt); `observation` in der Antwort ist der jetzige Stand |
| 409 | `digest` | der Entwurf ist nicht der gezeigte |
| 409 | `stopped` / `disabled` | Not-Aus ist an / Assistent, Bereich oder Aufträge sind aus |
| 409 | `no_plan` | es lässt sich kein Plan vorlegen; `reason` (Code eines Schritts oder aus `planNote`), `error` sagt es im Satz |
| 409 | `plan_open` | dazu ist schon ein Plan offen (`planId`); geht vor `changed` |
| 409 | `explain_off` | KI-Hilfe nicht erlaubt, schon erklärt, Tageszahl oder Budget erreicht (`reason`) |
| 409 | `exists` / `covered` | den Auftrag gibt es schon (`orderId`) / das meldet eine feste Regel (`rule`) |
| 409 | `too_many` | 20 Aufträge |

### Beobachtung

```json
{
  "id": "obs_…", "rev": "3f0c…", "rule": "gateway", "area": { "id": "gateways", "label": "Gateways" }, "state": "open", "level": 1,
  "title": { "text": "…", "spans": [] }, "say": { "text": "…", "spans": [] }, "by": "rule",
  "explanation": { "state": "none", "text": null, "at": null, "nextAt": null, "reason": null },
  "evidence": [ { "text": "…", "spans": [] } ],
  "count": 4, "episodes": 1, "again": false, "attached": 0,
  "firstAt": "…", "lastAt": "…", "openedAt": "…", "endedAt": null, "end": null, "mutedUntil": null,
  "plan": { "id": "plan_…", "state": "open" }, "planNote": null,
  "go": { "id": "gateway", "label": "…", "href": "/gateways#gw/3" },
  "can": { "done": true, "mute": true, "unmute": false, "plan": false, "explain": false }
}
```

- `state`: `open` offen, `done` erledigt, `self` von selbst gelöst, `mute` stumm. Wartendes (noch nicht reif) wird nicht gezeigt.
- `rev`: Stand des Gezeigten (Zustand, Stufe, Titel, Text, Plan). Bei `done`, `mute` und `plan` mitschicken. Neue Belege allein ändern ihn nicht.
- **Jeder Text in diesem Vertrag** ist `{ text, spans }` oder `null`, nie eine bloße Zeichenkette: `title`, `say`, `evidence[]`, `explanation.text`, `end.text`, `planNote.text`, `problem.text`, `target`, `values[]`, `warnings[]`, `taintedText`, `often`, `card[]` (mit `label` dazu), `origin.text`, Titel und Sätze der Berichte.
  `spans[].value: true` ist ein echter Wert. Als Textknoten einsetzen. Sprache der lesenden Person (eine KI-Erklärung in der Sprache des Servers). Bloße Zeichenketten sind nur feste Beschriftungen (`label`, `hint`, `area.label`) und Namen in Tabellen (`gateways[].name`).
- `by`: `rule` („Feste Regel, ohne KI“) oder `ai` („Mit KI erklärt“, genau dann ist `explanation.state` `done`). `say` ist immer der Text der festen Regel; ist `explanation.text` da, steht er **zusätzlich** zur Verfügung und ersetzt ihn in der Anzeige.
- `explanation.state`: `none` (keine vorgesehen), `waiting` (kommt gleich), `retry` (Anbieter antwortete nicht, neuer Versuch um `nextAt`), `done`, `failed` (kein weiterer Versuch von selbst), `blocked` (`reason`: `not_allowed`, `read_area_off`, `day_limit`, `budget`, `not_ready`, `flood`).
- `end`: `{ code, text, by, at }` oder `null`. `code`: `plan`, `person`, `solved`, `muted`, `area_off`, `restored`, `aged` (nach 7 Tagen von selbst zu).
- `planNote`: `null` oder `{ code, text }`, warum kein Plan dabei ist: `area_off` (Aktionsbereich steht auf „Aus“), `watch_only`, `room` (genug offene Vorschläge), `rejected`, `paused` (30 Tage), `expired`, `flood`, `no_space`, `gateway_offline`, `daily_limit`, `failed` (der Plan hat nicht geklappt) oder ein Code aus `assistant.plan.err.*`. Regeln ohne Aktion haben `null`.
- `can.plan`: ein Plan lässt sich anfordern. `go`: Knopf zur passenden Seite oder `null`.

### Nachfragen im Gespräch

`POST /api/v1/assistant/runs` nimmt zusätzlich `observationId`, **nur bei der ersten Frage eines neuen Gesprächs** (zusammen mit `conversationId`: 400 `invalid`, `field: "observationId"`). Folgefragen tragen den Verlauf ohnehin mit. Der Server legt der Frage den Text der Beobachtung bei, als Text von Fremden markiert.
**Namen gehen dabei nie hinaus**, unabhängig vom Schalter „Gerätenamen ersetzen“ aus Stufe 1: Geräte, Räume, Gateways und Speicherziele werden einzeln ersetzt, bevor der Satz entsteht. Das gilt für das ganze Gespräch, auch für Folgefragen,
Werkzeugergebnisse und einen neuen Versuch. Nur was der Mensch selbst tippt, bleibt wie in Stufe 1. Aus Aufträgen und Wochenberichten geht nichts in ein Gespräch über.
Ist der Lesebereich aus Stufe 1 dafür aus (`certs` → `domains`, `gateways`/`zigbee`/`internet`/`devices` → `gateways`, `backups` → `messages`), bleibt die Beilage weg. Beobachtungen aus `devices` werden nie beigelegt.

## KI-Erklärung

- Nur `gateway`, `internet` (Schalter `gateways`) und `zigbee` (Schalter `zigbee`), dazu muss der Lesebereich „Gateways“ aus Stufe 1 an sein.
- **Eine Anfrage ohne Werkzeuge** mit eigener fester Anweisung. Der Inhalt besteht nur aus festen Bezeichnungen, Zahlen, Uhrzeiten, Wörtern aus einer festen Liste und Platzhaltern (`Gateway-1`, `Gerät-1`, `Raum-1`). Freier Text kann technisch nicht hinein (`facts.js` wirft sonst). Kein Schalter für Namen.
- Ausgabe höchstens 2.000 Tokens, geringste Denkstufe des Modells. Antwort: reiner Text, ohne Auszeichnung und Links, höchstens 600 Zeichen; Platzhalter ersetzt erst der Server bei der Anzeige.
- Je Beobachtung höchstens eine Erklärung, höchstens 3 Anfragen am Tag (Versuche zählen). Antwortet der Anbieter nicht: ein Versuch nach einer Stunde, danach nur noch auf Knopfdruck. Nie ein anderer Anbieter.
- Not-Aus, Ausschalten oder Einspielen einer Sicherung bricht ab. Die Antwort wird dann verworfen, die Kosten zählen.

## Aufträge

Nur feste Vorlagen mit Zielen aus GateControl. Prüfen kostet nichts und braucht keine KI.

| `template` | `params` | Prüft | Mitteilung |
|---|---|---|---|
| `gateway_away` | `gateway`, `minutes` 15–1440 | Gateway länger als … weg | einmal je Ausfall, höchstens 3 am Tag |
| `internet_count` | `gateway`, `count` 1–20 | mehr als … Ausfälle seit Mitternacht | einmal am Tag |
| `storage_away` | `target`, `minutes` 15–1440 | Speicherziel länger als … weg | einmal je Ausfall, höchstens 3 am Tag |
| `disk_above` | `gateway` (0 = Server), `percent` 50–89 | Laufwerk voller als … % | einmal, wieder nach Unterschreiten um 5 Punkte |
| `cert_days` | `host`, `days` 15–60 | Zertifikat gilt kürzer als … Tage | einmal je Zertifikat |
| `zigbee_score` | `gateway`, `below` 10–95 | Note der Diagnose unter … | einmal, wieder nach Überschreiten um 5 Punkte |
| `backup_check` | `day` 0–6 (0 = Sonntag) oder 7 = täglich, `time` `"HH:MM"`, `days` 1–31 | Sicherungen der letzten … Tage da und vollständig, externe Ziele gut | nur, wenn etwas fehlt |

Dazu bei jeder Vorlage `night: true\|false` (auch in der Ruhezeit melden, Vorgabe `true`; bei `false` erst danach, wenn es dann noch gilt).

- **KI:** Steht `orders` an, bekommt das Gespräch das Werkzeug `propose_order`. Es füllt die Vorlage und legt einen **Entwurf** an, sonst nichts. Der Lauf hat dann `orderId` (sonst `null`), der Schritt `propose_order` in `steps` ebenfalls. Angelegt wird mit `POST /orders/:id/confirm`. Ein Entwurf ändert sich nie; ein neuer im selben Gespräch hat eine neue `id` und löscht den alten. Entwürfe verfallen nach 24 Stunden.
- **Was die KI ausgesucht hat**, zeigt die Karte: `warnings` nennt ein Ziel oder einen Wert, den der Mensch in diesem Gespräch nicht gesagt hat („eine Stunde“ sind 60 Minuten; „ein paar Stunden“ oder „jeden Montag“ nennen keine Zahl). Im Zweifel gilt ein Wert als Wahl des Assistenten (`by: "assistant"`), auch die Ruhezeit; für sie gibt es eine Warnung nur, wenn sie den Worten widerspricht oder ungefragt eingeschränkt wurde. `tainted: true`: Sie hatte vorher Text gelesen, den andere geschrieben haben, **und** es gibt mindestens eine Warnung; dann `taintedText` groß zeigen. Die Prüfsumme deckt beides ab.
- **Gesperrte Themen** prüft der Server an den Worten des Menschen, nicht nur in der Anweisung. Hat der Server in einem Gespräch einen Auftrag deshalb abgelehnt, merkt er sich das am Gespräch: Dort geht kein Auftrag mehr (neues Gespräch nötig): Personen (auch Namen der Konten), Anwesenheit, Kinder und ihre Geräte, Alarm und Türen, Kameras, Inhalte (Mails, Chats, aufgerufene Seiten). Es gibt dafür auch keine Vorlage und kein Ziel.
- **Doppelt:** gleiche Vorlage und gleiches Ziel → `exists`. Was eine feste Regel meldet (Zertifikat unter 15 Tagen, Laufwerk ab 90 %) → `covered`.
- **Mitteilung** nur an die Person des Auftrags. Ist sie kein aktiver Administrator mehr: Auftrag `paused`, `pause: "creator"`; ein anderer kann ihn mit `take` übernehmen.
- **Zeit:** Zeitzone des Servers. Gibt es die Uhrzeit am Tag der Umstellung nicht, läuft er direkt danach; gibt es sie zweimal, nur beim ersten Mal. Verpasste Läufe werden bis 12 Stunden später einmal nachgeholt.

```json
{
  "id": "order_…", "digest": "<64 Zeichen>", "state": "active", "pause": null, "template": "gateway_away", "params": { "gateway": 3, "minutes": 60, "night": true },
  "title": { "text": "…", "spans": [] }, "target": { "text": "Gateway „Zuhause“", "spans": [] },
  "values": [ { "field": "minutes", "label": "Dauer", "text": "2 Stunden", "spans": [], "by": "person" } ],
  "warnings": [ { "code": "target_not_named", "field": "target", "text": "…", "spans": [] } ], "tainted": false, "taintedText": null, "often": { "text": "…", "spans": [] },
  "card": [ { "label": "Wann?", "text": "…", "spans": [] } ],
  "cost": "none", "createdBy": { "name": "Alex Muster", "self": true }, "createdAt": "…", "expiresAt": null,
  "lastCheckedAt": "…", "lastFiredAt": null, "nextAt": null, "count": 0, "problem": null,
  "can": { "confirm": false, "pause": true, "resume": false, "take": false, "delete": true }
}
```

`target`: das Ziel, `null` bei `backup_check`. `values[].field`: `minutes`, `count`, `percent`, `days`, `below`, `day`, `time`, `night`; `by`: `person` oder `assistant`. `warnings[].code`: `target_not_named` oder `assistant_value`, `field` nennt das Ziel (`target`) oder den Wert.
`can.confirm`, `can.resume` und `can.take` sind `false`, solange der Not-Aus an ist oder die Aufträge aus sind. `warnings`, `tainted` und `taintedText` gibt es nur am Entwurf, danach sind sie `[]`, `false`, `null`. `state`: `draft`, `active`, `paused`. `pause`: `person`, `creator`, `restored`. `problem`: `null` oder `{ code: "target_gone", text }`.

## Wochenbericht

Montags um 07:40 für die Woche davor (Montag 00:00 bis Sonntag 24:00, Zeitzone des Servers), nachgeholt bis Dienstagabend. Zahlen vom Server. Nur aus eingeschalteten Bereichen.

```json
{
  "id": "2026-W52", "from": "…", "to": "…", "partial": false, "quiet": false, "by": "rule",
  "title": { "text": "…", "spans": [] }, "say": { "text": "…", "spans": [] },
  "numbers": { "open": 3, "opened": 4, "self": 2, "done": 1, "plansProposed": 2, "plansApproved": 1, "costCents": 14 },
  "gateways": [ { "name": "Zuhause", "percent": 99.9, "minutes": 9, "minutesBefore": 6 } ],
  "internet": [ { "name": "Zuhause", "outages": 2, "outagesBefore": 5 } ],
  "certificates": { "valid": 7, "all": 8 }, "backups": { "complete": 7, "all": 7 }, "zigbee": [ { "name": "Zuhause", "score": 82, "scoreBefore": 82 } ],
  "todo": [ { "observationId": "obs_…", "title": { "text": "…", "spans": [] }, "planId": null } ]
}
```

Abschnitte ausgeschalteter Bereiche sind `null`. `minutesBefore`, `outagesBefore`, `scoreBefore`: Vorwoche oder `null`. `partial`: Die Überwachung lief nicht die ganze Woche.
Mit `ai.report` schreibt die KI `say` (`by: "ai"`), höchstens zwei Sätze, und bekommt dafür nur Summen, keine Gateways und keine Platzhalter. `quiet`: nichts los, keine KI, **keine Mitteilung**. Berichte bleiben 26 Wochen.

## Einstellungen

`GET /settings`, `PUT /settings` (nur geänderte Felder):

```json
{
  "settings": { "areas": { "certs": "off", "backups": "off", "gateways": "off", "zigbee": "off", "internet": "off", "devices": "off" },
    "ai": { "gateways": false, "zigbee": false, "report": false }, "orders": false, "report": false,
    "quiet": { "from": "22:00", "to": "07:00" }, "budgetCents": 500, "maxOpen": 3, "maxNotices": 3 },
  "areas": [ { "id": "certs", "label": "Zertifikate", "hint": "…", "mode": "off", "modes": ["off", "watch", "suggest"], "actions": [ { "id": "cert_retry", "area": "routes", "areaLabel": "…", "mode": "off" } ] } ],
  "ai": [ { "id": "gateways", "label": "…", "hint": "…", "on": false, "blocked": null } ],
  "limits": { "budgetCents": { "min": 0, "max": 2000 }, "maxOpen": { "min": 1, "max": 10 }, "maxNotices": { "min": 1, "max": 10 } },
  "budget": { "month": "2026-12", "limitCents": 500, "usedCents": 62, "estimated": false, "level": "ok", "restCents": 1500 },
  "today": { "explained": 1, "explainMax": 3, "notices": 0, "steps": 0, "stepsMax": 10 },
  "mutedRules": [ { "rule": "device", "label": "…" } ],
  "stopped": null,
  "experience": [ { "action": "backup_create", "trigger": "watch", "proposed": 3, "approved": 2, "rejected": 1, "expired": 0, "withdrawn": 0, "done": 2, "unconfirmed": 0, "failed": 0, "undone": 0, "helped": 2, "notHelped": 0 } ],
  "offers": [ { "field": "resource_disk_threshold", "suggested": 85 }, { "field": "backup_reminder_days", "suggested": 14 } ]
}
```

- `internet` und `devices` haben kein `suggest`. Steht `areas[].mode` auf `suggest` und eine Aktion darin auf `off`, kommt kein Plan: Hinweis mit Knopf, der über `PUT /plans/settings` den Bereich `area` auf `ask` stellt.
- `ai[].blocked`: `null` oder `read_area_off` (Lesebereich „Gateways“ ist aus). `quiet.from` = `quiet.to`: keine Ruhezeit.
- `budgetCents` ist ein Teil des Monatslimits aus Stufe 1, nie zusätzlich, und höchstens so groß. `restCents`: was für eigene Fragen mindestens bleibt.
- `offers`: Prüfungen von GateControl, für die noch **nie** ein Wert gespeichert wurde, mit dem Vorschlag aus `alertChecks.suggestions()` (sonst `[]`, auch ohne Lizenz `email_alerts`). Übernehmen: `PUT /api/v1/settings/alerts` mit `{ [field]: suggested }`; „Aus lassen“ speichert `0` und das Angebot verschwindet.
- Bereich auf „Aus“: offene Beobachtungen darin werden geschlossen (`area_off`), ihre Pläne zurückgezogen. Von „Auch vorschlagen“ auf „Beobachten“: nur die Pläne.
- Wer etwas ändert, steht im Protokoll (`assistant_watch_settings_changed`, `source: "admin"`).

## Mitteilungen

| Ereignis | Zeile (Regel) | Wann | „Ansehen“ öffnet |
|---|---|---|---|
| `assistant_watch_plan` | `assistant_watch`, normal | Beobachtung mit offenem Plan. Zusätzlich Knopf **Ablehnen** wie in Stufe 2 | `/portal/plan/<id>` |
| `assistant_watch_note` | `assistant_watch`, normal | Beobachtung ohne Plan | `/portal/observation/<id>` |
| `assistant_watch_digest` | `assistant_watch`, normal | mehrere auf einmal: nach der Ruhezeit oder bei einer Flut | `/portal/observations` |
| `assistant_order_fired` | `assistant_order`, normal | ein Auftrag hat angeschlagen; nur an seine Person | `/portal/orders` |
| `assistant_week_report` | `assistant_report`, info | Wochenbericht, nicht bei `quiet` | `/portal/report/<Woche>` |

- **Portal-Ziele** leiten auf die Anmeldung der Verwaltung weiter und danach auf `/approvals?observation=<id>`, `/approvals?tab=observations`, `/approvals?tab=orders`, `/approvals?report=<Woche>` (Seite der Oberfläche).
- **Der Text nennt nie Namen oder Domains**, nur Thema, Zahlen und Risiko. Einen Knopf „Nicht mehr melden“ gibt es dort nicht.
- **Nichts doppelt:** Hat GateControl zu derselben Sache schon selbst eine Mitteilung erzeugt (bei Zertifikaten: für genau diese Domain), kommt vom Assistenten keine, auch nicht mit Plan. Die Zahl im Menü und das Portal zeigen ihn.
- Höchstens `maxNotices` am Tag, Aufträge zählen eigens (3 je Auftrag, 10 je Person). Was darüber liegt, steht nur im Verlauf.
- **Ruhezeit** sammelt; danach eine Mitteilung über das, was dann noch offen ist. Alarm, Sicherheit und alle anderen Mitteilungen von GateControl laufen unverändert vorbei: Der Assistent bündelt oder verschiebt nur seine eigenen.
- Gelöst, erledigt oder stumm: Die Mitteilung wird zurückgezogen.

## Stummschalten

Wirkt nur auf den Assistenten; Dashboard und Mitteilungen von GateControl bleiben. Gemerkt wird die Stufe. Steigt `level` darüber, wird die Beobachtung wieder `open` (und gemeldet), auch bei „Solche Beobachtungen nie“.

## Not-Aus

`POST /plans/stop-all` stoppt Änderungen, Überwachung und Aufträge und bricht eine laufende KI-Erklärung ab. Lesen, Stummschalten und „Ist erledigt“ gehen weiter, Anfordern und Anlegen nicht (`stopped`).
Nach dem Aufheben steht der Lesezeiger am Ende des Protokolls, und die Anlaufzeit von 15 Minuten gilt erneut. Dasselbe gilt für das Ausschalten und Einschalten des Assistenten.

## Vorbereitung für Stufe 4

- `assistant_experience` zählt je Aktion und Auslöser: vorgeschlagen, freigegeben, abgelehnt, abgelaufen, zurückgezogen, erledigt, unbestätigt, gescheitert, zurückgenommen, hat geholfen, hat nicht geholfen, dazu die letzten 20 Ausgänge.
- `policy.barred({ action, tainted })` nennt den Grund, warum ein Schritt **nie allein** laufen darf: `tainted` (fremder Text im Spiel) oder `never_alone` (Routen, Zertifikate, Stummschalten, Seiten erlauben, Zigbee-Kanal). `policy.decide` wertet das schon als feste Sperre aus. Es antwortet weiter nur `off` oder `ask`; eine Betriebsart „Selbstständig“, einen Schalter oder einen Weg dorthin gibt es nicht.

## Datenmodell (Migration 182)

`assistant_observations`, `assistant_watch_events` (gezählte Ereignisse, 35 Tage), `assistant_watch_mutes`, `assistant_watch_memory` (Ablehnungen), `assistant_orders`, `assistant_reports`, `assistant_experience`,
dazu `assistant_plans.observation_id`, `assistant_plans.origin` und `ai_requests.origin` (`NULL` = Gespräch, sonst `watch` oder `report`). In keiner Sicherung und nicht in der Kopie vor Migrationen. Geschlossene Beobachtungen bleiben 90 Tage.
