# KI-Assistent, Stufe 2: Pläne mit Freigabe – Vertrag des Serverteils

Status: **Serverteil**, nach dem Update steht alles auf „Aus“. Baut auf `docs/feature-ki-assistent.md` (Stufe 1) auf; alles dort
gilt weiter: Lesewerkzeuge, Ersetzen, Limits, Verlauf. Die Oberfläche (Plan in der Seitenleiste, Seite „Freigaben“,
Einstellungen) baut auf diesem Vertrag auf.

Der Assistent legt einen **Plan** vor. Ein Administrator gibt ihn mit einem Knopf frei. Der **Server** führt ihn aus, prüft
jeden Schritt und nimmt ihn zurück, wenn er nicht wirkt. Die KI ist an Freigabe und Ausführung nicht beteiligt.

Code: `src/services/assistant/plans/` (Vorschlag, Speicherung, Freigabe, Ablauf, Einstellungen), `…/plans/actions/` (Aktionen),
`src/routes/api/assistantPlans.js`, `src/services/reauth.js` (erneute Bestätigung, gemeinsam mit der SSH-Fernwartung), `src/utils/actor.js` (Akteur im Protokoll), Migration 179. Tests: `tests/assistant_plans_*.test.js`.

## Grundsätze

- **Die KI schlägt nur vor.** Sie hat genau ein Werkzeug dafür, `propose_plan`. Es legt einen Plan an und ändert sonst nichts. Im
  Werkzeugverzeichnis bleibt nur die Stufe „Lesen“ ausführbar (`RUNNABLE`). Freigeben, ausführen, anhalten, zurücknehmen und
  einstellen gibt es nur als API für Menschen. „Ja, mach“ im Gespräch ist eine Frage wie jede andere und bewirkt nichts.
- **Der Plantext kommt vom Server**, mit den echten Werten. Kein Wort der KI steht darin, außer einem neuen Namen, einer Seite oder
  einem Kanal, und die sind gekennzeichnet, wenn sie nicht vom Menschen stammen.
- **Freigegeben wird genau das, was dasteht**: Prüfsumme über den ganzen Plan, und vor jedem Schritt der Vergleich mit „Vorher“.
- **Höchstens die Rechte der freigebenden Person**, vor jedem Schritt neu geprüft. Lizenzgrenzen, Sperren und Prüfungen der Dienste
  gelten wie beim Klick im Portal.
- **Nie von selbst weiter** nach einem Neustart, einem Fehler oder einer Abweichung.

## Feature-Erkennung

`GET /api/v1/assistant` hat ab dieser Version `plans` (fehlt das Feld: Server ohne Pläne, alles Folgende weglassen):

```json
"plans": { "version": 1, "maxSteps": 5, "enabled": true, "stopped": false, "open": 2, "runningId": null }
```

`enabled`: mindestens ein Bereich steht auf „Fragen“. `feature.stage` ist dann weiter die Stufe des Gesprächs (1).
`pageState()` (Seitenaufbau) hat bei eingeschaltetem Assistenten zusätzlich `openPlans` (Zahl für einen Hinweis im Menü). Für Administratoren hat es immer `hasPlans: true|false`,
auch bei ausgeschaltetem Assistenten: Gibt es Pläne, bleibt der Menüpunkt „Freigaben“ für „Rückgängig machen“ erreichbar. Für alle anderen fehlt das Feld. `middleware/locals.js` gibt
`assistant` bei ausgeschaltetem Assistenten als `null` weiter; die Oberfläche reicht `hasPlans` dort getrennt durch.

Jeder Lauf hat `planId` (der Plan, den er vorgelegt hat, sonst `null`). Der Schritt `propose_plan` erscheint in `steps` wie ein
Werkzeugaufruf und trägt bei Erfolg ebenfalls `planId`; er zählt nicht in `lookups`, `changes` bleibt 0.

## Zustände eines Plans

| `state` | Bedeutung | geht über in |
|---|---|---|
| `open` | wartet auf eine Entscheidung | `running`, `rejected`, `replaced`, `expired`, `canceled` |
| `running` | läuft (`phase: "apply"`) oder wird zurückgenommen (`phase: "undo"`) | alle darunter |
| `done` | die freigegebenen Schritte sind erledigt und geprüft; der Rest kann noch `waiting` sein | `running` (Rest oder Rücknahme) |
| `failed` | ein Schritt ging nicht, der Rest lief nicht. Was gilt, steht am Schritt | `running` (Rücknahme) |
| `needs_attention` | „Bitte ansehen“: Der Server weiß nicht sicher, was gilt, oder die Rücknahme ging nicht | `running` (Rücknahme früherer Schritte) |
| `interrupted` | der Server startete mitten im Plan neu; der laufende Schritt wurde nachgeprüft | `running` (Rest oder Rücknahme) |
| `canceled` | abgebrochen: Not-Aus, Bereich oder Assistent ausgeschaltet, Person darf nicht mehr, Sicherung eingespielt | `running` (Rücknahme) |
| `rejected` / `replaced` / `expired` | abgelehnt / durch einen neuen Plan ersetzt / niemand hat entschieden | – |

Dazu `waiting_human`: Der Plan wartet auf den Schritt des Menschen am Server (`docs/feature-ki-assistent-einrichten.md`, „Paket 2“). Angehalten, bevor etwas erledigt ist: `canceled` mit Code `halted`.

Zustand eines Schritts: `waiting`, `running`, `ok`, `failed` (es gilt der Stand von vorher), `rolled_back` (zurückgenommen),
`attention` (unklar), `skipped` (nicht ausgeführt), `undone` (rückgängig gemacht).

Jeder Wechsel vergleicht den alten Zustand in der Datenbank (`UPDATE … WHERE state = ?`). Ein eindeutiger Index lässt höchstens
**einen** Plan im Zustand `running` zu.

## API

Basis `/api/v1/assistant/plans`. **Nur angemeldete Administrator-Sitzung**; API-Tokens bekommen immer 403, `POST` und `PUT`
brauchen `X-CSRF-Token`. Fehler: `{ ok: false, code, error, … }`, `error` ist übersetzt (`assistant.plan.api.<code>`).
Alle Administratoren sehen dieselben Pläne. `conversationId` steht nur für die Person darin, der das Gespräch gehört.

| Weg | Wirkung |
|---|---|
| `GET /?state=open\|done\|expired&limit=50` | `{ plans: [Plan], counts: { open, done, expired } }`, neueste zuerst. `open` = `open` und `running`, `expired` = `expired`, `done` = alles andere |
| `GET /:id` | `{ plan }` |
| `POST /:id/confirm` `{ digest, for: "approve" \| "undo" }` | erneute Bestätigung beginnen (siehe unten): `{ methods, passkeyOptions? }` |
| `POST /:id/approve` `{ digest, upTo, confirmation? }` | Freigabe der Schritte bis `upTo`. **202** `{ plan }`, der Plan läuft im Server |
| `POST /:id/reject` | ablehnen, nur aus `open` |
| `POST /:id/stop` | „Nach diesem Schritt anhalten“, nur aus `running` |
| `POST /:id/undo` `{ digest, confirmation? }` | alle erledigten Schritte mit Rücknahme zurücknehmen, der letzte zuerst. **202** |
| `POST /:id/renew` `{ replace? }` | „Als neuen Plan vorlegen“ / „Neuen Plan machen“: dieselben noch nicht erledigten Schritte mit frisch gelesenen Werten, ohne KI. **201** `{ plan }`. Ist im selben Gespräch ein anderer Plan offen: 409 `would_replace`, erst mit `replace: true` tritt der neue an seine Stelle |
| `GET /:id/events?after=N` | Fortschritt (Server-Sent Events) |
| `GET /settings`, `PUT /settings` | siehe Einstellungen |
| `POST /stop-all` | Not-Aus, ohne Bestätigung. Antwort wie `GET /settings`, dazu `calledOff` (Zahl abgesagter Kanalwechsel). Ist `planned` darin nicht leer, ließ sich etwas **nicht** absagen: deutlich zeigen. Ist `sending` nicht leer, geht ein Wechsel gerade ans Gateway und ist nicht mehr aufzuhalten: „Ein Wechsel läuft gerade“ zeigen |
| `POST /resume/confirm`, `POST /resume` `{ confirmation }` | Änderungen wieder erlauben, **immer** mit Bestätigung. Antwort beider wie `GET /settings` bzw. `{ methods, passkeyOptions? }` |

| HTTP | `code` | Bedeutung |
|---|---|---|
| 400 | `invalid` | Eingabe falsch (`field`) |
| 403 | `confirm_required` | diese Sitzung muss sich erst bestätigen: Dialog zeigen, mit `POST …/confirm` beginnen |
| 403 | `confirm_failed` | Passkey, Code oder Passwort falsch. Neu beginnen |
| 409 | `confirm_expired` | Bestätigung abgelaufen, schon benutzt oder für etwas anderes. Neu beginnen |
| 429 | `confirm_locked` | zu viele Fehlversuche (5 in 10 Minuten) |
| 409 | `confirm_unavailable` | gerade gibt es nichts, womit sich die Person bestätigen kann. `methods` in der Antwort sagt warum: `none` immer, `held` = eben den letzten eigenen Faktor entfernt, `waiting` = Zeitpunkt, ab dem es wieder geht. Ohne `waiting`: erst einen Passkey oder 2FA einrichten. `error` passt schon dazu |
| 404 | `not_found` | Plan gibt es nicht |
| 409 | `closed` | schon entschieden, `state`, `by` und `at` sagen, von wem und wann |
| 409 | `expired` | abgelaufen |
| 409 | `digest` | die Prüfsumme passt nicht zu dem, was der Server vorgelegt hat: neu laden |
| 409 | `other_running` | ein anderer Plan läuft gerade (`planId`) |
| 409 | `stopped` | der Not-Aus ist an |
| 409 | `area_off` | der Bereich eines Schritts oder der Assistent ist ausgeschaltet |
| 429 | `daily_limit` | mehr Schritte, als heute noch erlaubt sind (`left`) |
| 409 | `undo_changed` | jemand hat die Stelle seitdem geändert (`n`); es wurde nichts zurückgenommen |
| 409 | `undo_none` | nichts (mehr) zurückzunehmen |
| 409 | `not_renewable` | der Plan ist noch offen, läuft, ist vollständig erledigt oder wurde schon neu vorgelegt (`renewedAs`) |
| 409 | `would_replace` | im selben Gespräch ist ein anderer Plan offen (`planId`) |
| 409 | `not_possible` | ein Schritt lässt sich jetzt nicht vorlegen: `n`, `reason` (Code eines Schritts), `error` sagt es im Satz |

### Erneute Bestätigung

Der Server entscheidet je Anmeldesitzung und sagt es im Plan (`needsConfirm`):

- **Dieselbe Sitzung**, in der der Plan angefragt wurde (Seitenleiste): Der Klick reicht. Ausnahme: Aktionen mit `confirm: "always"` (etwas Neues einrichten) brauchen die Bestätigung in jeder Sitzung; `confirm.approve` im Plan sagt es.
- **Jede andere Sitzung** (Handy, zweiter Administrator, neue Anmeldung) und jede unbekannte: erst bestätigen. Das gilt für `approve`,
  auch für weitere Schritte, und für `undo`. Ein neu vorgelegter Plan (`renew`) behält die Sitzung der ursprünglichen Bitte, sonst ließe sich die Bestätigung damit umgehen.
- `resume` braucht sie immer. `reject`, `stop` und `stop-all` brauchen sie nie.

Ablauf:

1. `POST /:id/confirm` → `{ methods: { passkey, totp, password }, passkeyOptions? }`. Genau eines ist `true`: Passkey, sonst Code der 2FA-App, sonst Passwort (wie bei „Fernwartung per SSH“).
   Ein neu eingerichteter Faktor zählt erst nach 24 Stunden, bis dahin der ältere oder das Passwort; `methods.waiting` (ISO-Zeit) sagt, ab wann. Nach dem Entfernen des letzten eigenen Faktors
   genügt das Passwort erst nach 24 Stunden wieder (`confirm_unavailable`, `methods.held`). `confirm_failed` kann `reason` haben: `waiting` (Passkey zu neu), `unavailable` (Firmenverzeichnis nicht erreichbar).
2. Dieselbe Anfrage wie sonst, mit `confirmation: { passkey }` (Antwort des Browsers auf `passkeyOptions`), `{ code }` oder `{ password }`.

Eine Bestätigung gilt 2 Minuten, einmal, nur in dieser Sitzung, für diese Person, diesen Zweck, diesen Plan und diese Prüfsumme. Auch ein Fehlversuch verbraucht sie. Die Fehlversuche
zählen gemeinsam mit denen der SSH-Fernwartung. Zur Sitzung der Bitte speichert der Server nur einen Hashwert und gibt ihn nie aus.

### Plan

```json
{
  "id": "plan_…", "state": "open", "phase": null,
  "trigger": "chat", "requestedBy": { "name": "Alex Muster", "self": true },
  "risk": "medium", "digest": "<64 Zeichen>", "tainted": true,
  "createdAt": "…", "expiresAt": "…", "startedAt": null, "endedAt": null,
  "decision": null,
  "approvedUpTo": 0, "stopRequested": false,
  "can": { "approve": [1, 2], "reject": true, "stop": false, "undo": false, "renew": false },
  "needsConfirm": false,
  "result": null,
  "replacedBy": null, "renewedFrom": null, "renewedAs": null, "conversationId": "conv_…", "lastSeq": 1,
  "steps": [ {
    "n": 1, "action": "dns_block", "area": "dns", "risk": "low", "reversible": "yes",
    "title": { "text": "Im DNS-Profil „Kinder“ eine Seite sperren: video.example.com", "spans": [ { "text": "Im DNS-Profil „" }, { "text": "Kinder", "value": true }, { "text": "…" } ] },
    "before": { "…": "wie title" }, "after": { "…": "…" }, "note": { "…": "…" },
    "warnings": [ { "code": "assistant_value", "text": "…", "spans": [] } ],
    "state": "waiting", "result": null, "confirmed": null, "approvedBy": null, "startedAt": null, "endedAt": null
  } ]
}
```

- **Jeder Text des Plans hat dieselbe Form** `{ text, spans }` oder ist `null`: `steps[].title`, `before`, `after`, `note`, `warnings[]` (mit `code` dazu), `steps[].result` und
  `result.title`, `result.text`, `result.help`. Nie eine bloße Zeichenkette. `spans[].value: true` ist ein echter Wert (Name, Domain): Die Oberfläche hebt ihn ab, damit ein
  Gerätename nie wie Plantext aussieht. Alles als Textknoten einsetzen. Die Sprache ist die der lesenden Person.
- `can.approve`: erlaubte Werte für `upTo`, leer = keine Freigabe möglich (auch bei Not-Aus). Bei `done` und `interrupted` mit wartenden Schritten sind es
  die Schritte danach („Schritt 2 auch ausführen“); auch das ist eine eigene Freigabe mit allen Prüfungen.
- `needsConfirm`: Diese Sitzung muss `approve` und `undo` bestätigen.
- `replacedBy`: der Plan, der diesen offenen Plan im Gespräch ersetzt hat. `renewedAs`: der Plan, der aus diesem über `renew` entstand; dessen `renewedFrom` zeigt zurück.
- `steps[].result`: was nach dem Schritt gilt oder warum er nicht ging, `null` solange er nicht lief.
- `decision`: `{ kind: "approved" | "rejected", by: "Kim Muster", at, via: "portal" | "notification" }`.
- `tainted: true`: den großen Hinweis zeigen (`assistant.plan.tainted`). Der Assistent hatte im Gespräch Text gelesen, den andere geschrieben haben, **und** ein
  Schritt trägt `target_not_named` oder `assistant_value`. Intern speichert der Server strenger, ob überhaupt fremder Text gelesen wurde (Teil der Prüfsumme, Sperre für Stufe 4).
- `steps[].confirmed`: `true` = nachgeprüft, `false` = ausgeführt, die Bestätigung steht noch aus (Zertifikat noch nicht ausgestellt, Gateway oder Webserver ließ sich nicht fragen, nach einem
  Neustart nur nachgesehen), `null` = nicht (erfolgreich) gelaufen. `result.unconfirmed` zählt diese Schritte auf, zum Beispiel `[2]`; dann heißt der Titel „Erledigt, eine Bestätigung steht noch aus“ statt „geprüft“.
- `warnings[].code`: `target_not_named` (dieses Ziel hat der Assistent ausgesucht, der Mensch hat es nicht genannt), `assistant_value` (diesen Wert hat der Assistent vorgeschlagen, er stammt weder vom Menschen noch aus GateControl),
  `public_guarded`, `public_open` (Route ist aus dem Internet erreichbar, mit oder ohne Zugriffsschutz davor; als Schutz zählt nur, was Fremde wirklich abhält: Zugriffsliste mit Einträgen, IP-Erlaubtliste, Anmeldung, Client-Zertifikat; bei TCP nur die IP-Erlaubtliste), `readable_name` (lesbare Form einer `xn--`-Domain), `allow_wins` (geht vor jede Sperrliste), `tcp`, `page_all`, `home_too`, `vpn_too`, `offline`, `repair` (Zigbee), `backup_drop`, `backup_drops`. Unbekannte Codes einfach mit ihrem Text zeigen.
- `result` (nach dem Ende, sonst `null`): `{ code, title, text, help, unconfirmed }`. `title` ist immer da; `text` ist der Satz des Schritts, an dem es hing, `help` sagt, was hilft, beide können `null` sein. `code` ist `done`, `partly`, `undone`, `failed`, `changed`, `attention`, `interrupted`
  oder der Grund eines Abbruchs (`stopped`, `disabled`, `area_off`, `approver`, `restored`) oder das Tageslimit (`daily_limit`); bei `rejected`, `replaced` und `expired` der Zustand selbst. Der Bericht kostet nichts, ihn schreibt der Server.

### Ereignisse

Jedes Ereignis eines Plans hat eine laufende Nummer, gespeichert in `assistant_plan_events`, und übersteht einen Neustart.
SSE: `id: <seq>`, `event: <type>`, `data: { seq, at, type, n?, plan }`, `plan` ist immer der **jetzige** Plan. Zuerst kommt alles
nach `after` (oder `Last-Event-ID`), dann live. Nach dem Ende (weder `open` noch `running`) schließt der Server. Vor jedem Ereignis prüft er, ob die Sitzung noch einem Administrator gehört, sonst schließt er ohne es zu senden.

| `type` | wann |
|---|---|
| `created` | vorgelegt |
| `approved` | freigegeben (`n` = bis zu diesem Schritt) |
| `step` | Schritt `n` hat seinen Zustand gewechselt |
| `stop` | Anhalten verlangt |
| `undo` | Rücknahme begonnen |
| `ended` | der Plan hat `running` oder `open` verlassen |

Für die Liste gibt es im allgemeinen Strom `/api/v1/events` das Ereignis `assistant_plan` mit `{ id, state }`.

## Vorschlag der KI: `propose_plan`

Angeboten nur, wenn ein Bereich auf „Fragen“ steht und der Not-Aus aus ist. Eingabe: `{ steps: [ { action, … } ] }`, 1 bis 5
Schritte, `action` aus der festen Liste der eingeschalteten Bereiche. Höchstens ein Plan je Frage, 5 offene Pläne je Person und 20 insgesamt.
Ein neuer Plan im selben Gespräch ersetzt den offenen davor („Anders, bitte …“ ist einfach die nächste Frage).

- **Ziele kommen nur aus GateControl.** Gateways über die Nummer, alles andere über genau das Wort, das die KI sieht (Platzhalter,
  Gerätename, Titel eines Fehlers). Verglichen wird im ersetzten Text. Passt nichts oder mehreres, wird abgelehnt.
- Ist der **Lesebereich** aus, zu dem ein Ziel gehört, geht nur ein Ziel, das der Mensch in diesem Gespräch selbst genannt hat.
- Hat der Mensch das Ziel in diesem Gespräch **nicht genannt** (ganzes Wort, wie es heißt), trägt der Schritt `target_not_named`. Ausnahmen: das einzige Gateway oder Profil und das Gateway der offenen Seite. Heißen zwei Objekte nach dem
  Entfernen unsichtbarer Zeichen gleich, wird abgelehnt.
- **Neue Werte** (Name, Seite, Kanal): Der Server sucht den Wert in den Fragen des Menschen und nimmt dessen Schreibweise. So wird aus
  „Laptop [Person-1]“ wieder „Laptop Lena“, wie getippt, nicht der volle Kontoname. Steht er dort nicht als ganzes Wort (und ist er
  nicht die Empfehlung von GateControl), wird er mit `assistant_value` gekennzeichnet. Unbekannte Platzhalter werden abgelehnt.
- Steuer-, Richtungs- und unsichtbare Zeichen verschwinden aus allen Werten im Plan, Zeilenumbrüche werden Leerzeichen, lange Werte gekürzt.
- **Bekannte Grenze:** „Genannt“ heißt erwähnt, nicht gewollt. Auf „Ist a.example sicher? Sperr nur b.example“ bleibt ein Plan für `a.example` ohne Kennzeichnung. Der Plan zeigt die Seite aber richtig an, darum muss er gelesen werden.
- Die KI erfährt nur: vorgelegt, mit den Kennungen der Schritte, oder warum nicht (fester Satz `assistant.plan.err.<code>`, ohne Werte).
  Im Verlauf steht hinter ihrer Antwort `[Plan vorgelegt: … – Zustand]`, mit ihren eigenen Angaben.

## Aktionsverzeichnis

`src/services/assistant/plans/actions/`. Jeder Eintrag: `id`, `area`, `risk`, `reversible` (`yes` \| `until` \| `no` \| `not_needed`), `readArea`, `input` und

| Funktion | Aufgabe |
|---|---|
| `resolve(args, ctx)` | Angaben der KI → feste Parameter mit Nummern. Nur beim Vorschlag |
| `prepare(params, env)` | darf es jetzt sein? Vorprüfungen, Sperren, Lizenz → Texte Vorher, Nachher, Hinweise. Beim Vorlegen **und** direkt vor dem Schritt |
| `read(params)` | der jetzige Stand der Stelle, synchron: alles, was der Plantext behauptet. Verglichen vor dem Schritt |
| `mark(params)` | nur das, was der Schritt ändert (ohne Namen drumherum). Verglichen vor der Rücknahme; fehlt sie, gilt `read` |
| `apply(params, env)` | ausführen über den Dienst des Portals |
| `reached(params, state, { applied, since, was })` | gilt das gewünschte Ergebnis? (nach dem Schritt, nach einem Neustart); `was` ist der Stand davor |
| `verify(params, applied, env)` | hat es wirklich gewirkt? → Satz für den Bericht (auf Wunsch „noch nicht bestätigt“) oder Fehler |
| `undo(params, before, applied, env)` | nur diese Änderung zurück. Pflicht, außer bei `not_needed` und `no` |

Ein Eintrag mit `risk: "high"` oder ohne die Pflichtfunktionen lässt den Server nicht starten: Entfernende Aktionen brauchen erst den
Weg „Name eintippen und neu anmelden“.

| `id` | Bereich | Risiko | Zurück | Verglichen wird | Weg im Code | Besonderheit |
|---|---|---|---|---|---|---|
| `selftest_run` | `checks` | niedrig | nicht nötig | Gateway | `gatewayFeatures.set` | Gateway erreichbar; wartet bis 90 s auf das neue Ergebnis |
| `zigbee_check` | `checks` | niedrig | nicht nötig | Gateway | `zigbeeDiag.diagnosis` | |
| `backup_create` | `backups` | niedrig | nicht nötig | welche Sicherungen wegfallen | `autobackup.runBackup` | höchstens eine geschriebene Datei am Tag, auch wenn sie unvollständig war oder danach etwas scheiterte; nennt die Sicherung, die wegfällt |
| `problem_mute` | `problems` | mittel | ja | Zustand der Meldung | `logProblems.setState` | kurze feste Liste (langsamer Speicher, blockierter Server); nie, wenn in 7 Tagen ein Plugin, Sicherheit oder Alarm dahintersteckt. Gilt nur für Einträge ohne Plugin: Meldet später ein Plugin denselben Fehler, ist er wieder offen |
| `device_rename`, `gateway_rename` | `names` | niedrig | ja | Name | `peers.update` | Namensregeln des Portals, Name noch frei |
| `dns_block`, `dns_allow` | `dns` | niedrig, erlauben mittel | ja, nur dieser Eintrag | dieser Eintrag im Profil (die Texte nennen die Seite, nicht die Zahl der Einträge: verglichen wird genau, was dasteht) | `homeDns.updateProfile` | ändert die **jetzige** Liste um genau einen Eintrag; nie ganze Endungen (`*.de`), nie GateControl selbst |
| `route_on`, `route_off` | `routes` | mittel | ja | Domain, an/aus, Ziel mit Gerät und Port, aus dem Internet erreichbar, Zugriffsschutz (gilt auch vor der Rücknahme, denn die schaltet wieder ein) | `routes.setEnabled` | eindeutig ein oder aus; Lizenzgrenze; nie Portal, GateControl oder die benutzte Adresse; nie Routen von CON10ER |
| `host_create` | `hosts` | niedrig | ja, nur was er selbst angelegt hat | Domain, Gateway, noch nicht vorhanden | `hosts.create` | nur aus einer Karte, nie über `propose_plan`; immer mit Bestätigung: `docs/feature-ki-assistent-einrichten.md` |
| `host_create_login`, `host_publish` | `publish` (die erste auch `hosts`) | mittel | ja, zuerst wird geschlossen | wie `host_create`; die ganze Route mit Anmeldung | `hosts.create`, `routeAuth`, `routes.bulkUpdate` | wie `host_create`; geöffnet erst, wenn die Anmeldung nachweislich greift (`actions/loginGate.js`) |
| `cert_retry` | `routes` | niedrig | nein | Zustand und Ablauf | `tlsGuard.retryHost` | nur nach bestandener Vorprüfung, je Domain einmal am Tag, nie ein gesundes Zertifikat |
| `zigbee_channel` | `zigbee` | mittel | bis 03:00 | Kanal, geplanter Wechsel | `zigbeeDiag.channelChangeLogged` | nur nachts um 03:00; wird erst nach 03:00 freigegeben, gilt der Plan als überholt (`changed`), denn er nennt den Zeitpunkt; Sperren (Hausalarm, Firmware) wie im Portal |

Zu bleiben: Benutzer und Rechte, Schlüssel und Tresor, VPN, Firewall, DHCP, Notleitung, Alarm und Türen, Sicherungen löschen oder
einspielen, die eigenen Einstellungen (`locked` in den Einstellungen).

## Freigabe und Ablauf

1. `approve` prüft, falls nötig, zuerst die Bestätigung und dann in einem Zug: Zustand, Ablauf, Prüfsumme (die mitgeschickte **und** die neu berechnete), Not-Aus, Bereiche, Tageslimit,
   kein anderer Plan läuft. Wer zuerst kommt, gewinnt; die zweite Person bekommt `closed` mit Name und Uhrzeit.
2. Vor **jedem** Schritt: Not-Aus, Schalter, Tageslimit, „Anhalten“; ist die freigebende Person noch ein aktiver Administrator?
   Dann `prepare` und direkt vor `apply` der Vergleich des Stands. Weicht er ab, auch weil jemand das Ziel schon selbst hergestellt hat: Plan `failed`, Code `changed`, nichts wird überschrieben.
3. `apply`, dann `verify`. Wirkt der Schritt nicht, sieht der Server nach: Stand wie vorher → `failed`; Ziel erreicht → `undo` → `rolled_back`;
   etwas anderes → `attention`. Der Rest läuft nicht.
4. Browser schließen oder abmelden ändert nach der Freigabe nichts.
5. **Rücknahme** nur, wenn alle betroffenen Stellen noch so sind, wie der Plan sie hinterlassen hat (`mark`: ein neuer Gateway-Name stört nicht). Sonst `undo_changed`, ohne Änderung. Sie zählt
   nicht zum Tageslimit und geht auch bei Not-Aus und ausgeschaltetem Bereich, denn sie stellt nur her, was vorher galt.
6. **Neustart:** Der laufende Schritt wird mit `read` und `reached` nachgeprüft, der Plan steht auf `interrupted` (oder `needs_attention`). Der Rest braucht eine
   neue Freigabe.
7. **Verfall** nach der eingestellten Zeit (Vorgabe 24 Stunden), gemessen ab dem Vorlegen. Das gilt auch für den Rest eines angefangenen Plans.
8. **Not-Aus:** offene Pläne werden abgebrochen, ein laufender Schritt wird fertig, dann ist Schluss. Ein für 03:00 geplanter Kanalwechsel
   des Assistenten wird abgesagt, auch wenn das Gateway inzwischen anders heißt, nichts meldet oder der Server dazwischen neu gestartet ist. Solange der Not-Aus an ist, führt
   der Server um 03:00 keinen Wechsel des Assistenten aus. Was sich nicht absagen ließ, steht in `planned`, was genau in diesem Moment gesendet wird, in `sending`. Aufheben kann ihn nur ein Mensch über `resume` mit Bestätigung, auch das Einspielen einer Sicherung hebt ihn nicht auf.
9. **Sicherung eingespielt:** alle offenen Pläne `canceled` (`restored`), Rücknahme alter Pläne nicht mehr möglich, weil Nummern jetzt anderes bedeuten können. Alle Bereiche stehen danach auf „Aus“.

`policy.decide({ action, trigger, tainted, actor })` ist die eine Stelle, die „Aus“ (`off`) oder „Fragen“ (`ask`) antwortet.

## Einstellungen

`GET /plans/settings`, `PUT /plans/settings` (nur geänderte Felder: `areas`, `perDay`, `validHours`, `notify`):

```json
{
  "settings": { "areas": { "checks": "off", "backups": "off", "problems": "off", "names": "off", "dns": "off", "routes": "off", "zigbee": "off" },
    "perDay": 10, "validHours": 24, "notify": true },
  "areas": [ { "id": "checks", "label": "Prüfen", "hint": "Selbsttest und Diagnose neu starten", "mode": "off", "modes": ["off", "ask"], "actions": ["selftest_run", "zigbee_check"] } ],
  "locked": [ { "id": "users", "label": "Benutzer und Rechte" } ],
  "limits": { "perDay": { "min": 1, "max": 50 }, "validHours": [1, 12, 24] },
  "today": { "used": 2, "limit": 10 },
  "stopped": null,
  "planned": [ { "planId": "plan_…", "gateway": "Zuhause", "to": 25, "at": "…" } ],
  "stats": [ { "action": "dns_block", "approved": 3, "rejected": 1, "done": 2, "unconfirmed": 1, "failed": 0, "undone": 1 } ]
}
```

`stopped`: `null` oder `{ by, at }`. Ausschalten eines Bereichs bricht offene Pläne damit ab, Ausschalten des Assistenten alle. Tageslimit: Jeder ausgeführte Schritt
zählt (auch wenn er nicht wirkte), nicht aber einer, der schon an der Prüfung davor scheiterte; der Tag beginnt um Mitternacht in der Zeitzone des Servers. `planned`: Kanalwechsel des Assistenten, die für die Nacht vorgemerkt sind, je `{ planId, gateway, to, at }`. `sending`: solche, die gerade ans Gateway gesendet werden, je `{ planId, gateway, to }`, sonst `[]`. `stats` zählt die Erfahrung je Aktion (Grundlage für Stufe 4); nicht Bestätigtes zählt getrennt, nicht als Erfolg.

## Mitteilungen

| Ereignis | Zeile (Regel) | Wann |
|---|---|---|
| `assistant_plan_waiting` | `assistant_plan`, normal | 2 Minuten nach dem Vorlegen noch offen (Schalter `notify`) |
| `assistant_plan_done` | `assistant_plan_result`, normal | fertig, wenn der Plan länger als 30 Sekunden lief |
| `assistant_plan_failed` | `assistant_plan_result`, normal | fehlgeschlagen, abgebrochen oder unterbrochen |
| `assistant_plan_attention` | `assistant_plan_attention`, dringend | „Bitte ansehen“ |

Empfänger: Administratoren (Thema „System“). **Der Text nennt nie Namen oder Domains**, nur Zahl der Schritte und Risiko. Knöpfe an
`assistant_plan_waiting`: **Ansehen** (`open_portal` auf `/portal/plan/<id>`) und **Ablehnen** (`callback`, Kennung `assistant_plan_reject`). Einen Knopf
„Freigeben“ schickt der Server nie an Apps, und es gibt keinen Empfänger dafür. Nach der Entscheidung wird die Mitteilung zurückgezogen.

- **Ansehen:** `/portal/plan/<id>` leitet auf die Verwaltungsadresse zur Anmeldung weiter und danach auf `/approvals?plan=<id>` (Seite der Oberfläche).
  Die Portal-Anmeldung zählt dabei nicht: Freigeben kann nur eine Administrator-Sitzung, und weil es eine andere Sitzung ist als die der Bitte, mit erneuter Bestätigung (Fingerabdruck über den Passkey, sonst Code oder Passwort).
- **Ablehnen:** kommt über die Empfangsbestätigung der App (`push/ack`) an. Der Server prüft: Mitteilung stammt vom Kern, wurde diesem Gerät zugestellt, die Person ist
  jetzt ein aktiver Administrator, der Plan ist noch `open`. Bei jedem anderen Zustand passiert nichts.
- **Gesperrtes Handy:** Android führt solche Knöpfe ohne Entsperren aus (`authRequired = false`), wer das Handy in der Hand hat, kann also ablehnen. Schlimmste Folge: Der
  Plan ist abgelehnt, nichts wurde geändert, und er lässt sich mit einem Klick neu vorlegen. Die Windows-App fragt vor diesem Knopf ebenfalls
  nichts; ob er auf dem Sperrbildschirm erscheint, entscheidet Windows. Die Folge ist dieselbe.

## Protokoll

Eigene Einträge (`source: "assistant"`, `details.actor: "assistant"`): `assistant_plan_created`, `assistant_plan_step`, `assistant_plan_ended`, `assistant_plan_undone`.
Entscheidungen von Menschen (`source: "admin"`): `assistant_plan_approved`, `assistant_plan_rejected`, `assistant_plans_stopped`, `assistant_plans_resumed`, `assistant_plans_settings_changed`.

Einträge der **Dienste**, die während eines Schritts entstehen, bekommen denselben Akteur: `source: "assistant"`, `details.actor`, `approvedBy`, `planId`, `planStep` und am Ende
der Meldung „(AI assistant, approved by …)“. Das macht `utils/actor.js` (AsyncLocalStorage) nur innerhalb des Schritts; Einträge gewöhnlicher Aktionen bleiben Zeichen für Zeichen
gleich. Mitteilungen und Webhooks bekommen die Meldung ohne diesen Zusatz.

## Datenmodell (Migration 179)

`assistant_plans` (Auslöser, angefragt von, freigegeben von, Weg, Prüfsumme, Zustand, Ablauf), `assistant_plan_steps` (Aktion, Parameter, Stand vorher und nachher, Texte als
Schlüssel mit Werten, Zustand, Ergebnis), dazu die Spalte `scope` an `log_problems` (Geltung einer Stummschaltung), `assistant_plan_events`, `assistant_action_stats`. Getrennt vom Gespräch: Dessen Löschen lässt den Nachweis stehen. Personen stehen
mit Nummer und Name, damit der Nachweis auch ein gelöschtes Konto übersteht. Beendete Pläne bleiben 90 Tage. In keiner Sicherung und nicht in der Kopie vor Migrationen.

## Texte vom Server (i18n)

`assistant.plan.act.<id>.title|before|after|note`, `assistant.plan.ok.*`, `assistant.plan.err.*`, `assistant.plan.warn.*`, `assistant.plan.result.*`, `assistant.plan.api.*`,
`assistant.plan.area.*`, `assistant.plan.locked.*`, `assistant.plan.tainted`, `assistant.step.propose_plan`, `assistant.tool.propose_plan`, `push.type.assistant_plan_*`,
`push.body.assistant_plan_*`, `push.action.plan_view`, `push.action.plan_reject`, `st.event.assistant_plan*`. Texte der Oberfläche legt die Oberfläche unter `assistant.ui.*` an
(Risiko, Zustände, Knöpfe).

## Seit Stufe 3

Pläne kann auch der Server selbst vorlegen (`trigger: "watch"`, Feld `origin`), mit eigenen Grenzen und immer mit erneuter Bestätigung: `docs/feature-ki-assistent-beobachten.md`.
`today.used` und `stats` zählen weiter nur die Pläne aus Gesprächen. Der Not-Aus stoppt zusätzlich Überwachung und Aufträge.

## Seit „Neue Server einrichten“

Aktion `host_create`, `confirm: { approve, undo }`, `can.recheck`, `steps[].open`, `steps[].link` und `POST /:id/recheck`: `docs/feature-ki-assistent-einrichten.md`. Eine Aktion mit `notes: true` schreibt über `env.note` sofort auf,
was sie angelegt hat; ohne diese Notiz hat sie nichts angelegt, und es wird nichts zurückgenommen.

## Vorbereitet für Stufe 3 und 4

Gespeicherter Auslöser, getrennt „angefragt von“ und „freigegeben von“, eine Entscheidungsstelle, Pflicht zu Prüfen und Zurücknehmen, Pläne in der Datenbank,
Erfahrung je Aktion. **Nicht gebaut:** Zeitplan, Start durch Meldungen, „Selbstständig“, Ruhezeiten, Nachtbericht, Gegenprüfung, Freigeben aus einer App.
