# KI-Assistent, Stufe 1: Vertrag des Serverteils

**Stufe 2** (Pläne vorlegen, nach Freigabe ausführen): `docs/feature-ki-assistent-plaene.md`. Solange dort alles auf „Aus“ steht, gilt
hier jedes Wort unverändert, auch die Systemanweisung.

Status: **Serverteil**, nur lesen, nach der Installation aus. Die Oberfläche (Seitenleiste, Handyansicht,
Einstellungen) baut auf diesem Vertrag auf.

Der Assistent erklärt das Handbuch und sieht nach, was in GateControl los ist. Er ändert nichts. Nur
Administratoren mit angemeldeter Sitzung können ihn benutzen, nie ein API-Token. Der Aufbau ist so gewählt, dass
er später selbstständig arbeiten kann („Vorbereitet für später“, unten).

Code: `src/services/assistant/` (Lauf, Werkzeuge, Ersetzen, Antwort, Verlauf, Einstellungen, Handbuchsuche),
`src/services/ai/chat.js` (Art `chat` des KI-Dienstes), `src/services/ai/providers/*` (`chat()` je Anbieter),
`src/routes/api/assistant.js` (diese API), Migration 176. Tests: `tests/assistant_*.test.js`.

## Grundsätze

- **Der Server entscheidet, nie die KI.** Werkzeuge stehen in einem festen Verzeichnis, ausgeführt wird nur Stufe
  „Lesen“. Unbekannte Namen, falsche Eingaben und ausgeschaltete Bereiche werden abgelehnt.
- **Alles, was hinausgeht, ist vorher ersetzt** (Personen mit GateControl-Konto, Adressen, Domains) und von Schlüsseln
  befreit. **Namen ohne Konto** (Gäste, Kinder, Kontakte, „Annas Zimmer“) kennt GateControl nicht und ersetzt sie nicht;
  die Oberfläche sagt das (`assistant.sent.not_replaced`). Der
  KI-Dienst nimmt für `chat` nur Nachrichten an, die diese Stelle durchlaufen haben (`ERR_AI_UNSEALED`).
- **Ersetzt werden nur Werte, nie öffentlicher Text.** Systemanweisung, Werkzeugbeschreibungen, Beschriftungen, Seitennamen,
  Beispielfragen, das Handbuch sowie Namen, Hinweise und Handbücher **signierter** Plugins gehen so hinaus, wie sie jeder
  lesen kann (ohne Schlüssel). Sonst
  verriete die Lücke in einem bekannten Satz, dass ein Konto „Kurz“ heißt.
- **Gespeicherte Texte gehen nie hinaus.** Meldungen, Mitteilungen und Protokolle liefern nur Art, Zeit, Zahlen und feste Fehlerkennungen, auch
  für jede künftige Art (siehe „Freitext je Werkzeug“).
- **Netzanfragen gibt es nur an den gewählten KI-Anbieter**, für Gespräch und Modellliste. Lesewerkzeuge fragen kein Gateway und
  keine andere Adresse. Ausnahme der Stufe 2: Ein **freigegebener** Schritt eines Plans spricht über die Dienste des Portals mit dem
  eigenen Gateway, und die Vorprüfung eines Zertifikats fragt das DNS nach der eigenen Domain.
- **Der Lauf gehört dem Server.** Eine getrennte Live-Verbindung oder ein Seitenwechsel beendet ihn nicht.
- **Kein stiller Wechsel.** Antwortet der gewählte Anbieter nicht oder ist das Modell verschwunden, gibt es einen
  Fehler, nie einen anderen Empfänger.

## Allgemeines zur API

Basis: `/api/v1/assistant`. Jede Antwort hat `ok`. `POST`, `PUT` und `DELETE` brauchen wie überall den Kopf
`X-CSRF-Token`. Zeiten sind ISO 8601 (UTC), Beträge Cent (EUR, zwei Nachkommastellen möglich).

Fehlerantwort: `{ ok: false, code, error, field? }`. `error` ist übersetzt (`assistant.err.<code>`), `code` ist fest.

| HTTP | `code` | Bedeutung |
|---|---|---|
| 401 / 403 | – | keine Sitzung / kein Administrator / API-Token / CSRF (wie überall) |
| 400 | `invalid` | Eingabe falsch, `field` nennt das Feld |
| 404 | `not_found` | gibt es nicht **oder gehört jemand anderem** (kein Unterschied sichtbar) |
| 409 | `disabled` | der Assistent ist ausgeschaltet |
| 409 | `ai_off` | `GC_AI=off` auf dem Server |
| 409 | `no_provider` | kein Anbieter gewählt oder kein Schlüssel hinterlegt |
| 409 | `no_model` | noch kein Modell gewählt |
| 409 | `model_gone` | das gewählte Modell steht nicht mehr in der Liste des Anbieters |
| 409 | `effort_invalid` | die Stufe passt nicht zum Modell |
| 409 | `busy` | die Person hat schon einen laufenden Lauf, `runId` nennt ihn |
| 409 | `not_retryable` | „Noch einmal versuchen“ geht nur bei fehlgeschlagenen und abgebrochenen Läufen |
| 429 | `rate_limit` | zu viele Fragen dieser Person in einer Stunde |
| 402 | `budget` | das Limit des Assistenten ist erreicht, oder der Rest reicht für keine Frage mehr |
| 502 | `provider_error` | die Modellliste war nicht abrufbar |

### Feature-Erkennung

`GET /api/v1/assistant` gibt es ab dieser Version. **404 heißt: Server ohne Assistent**, der Knopf bleibt weg. Bei
200 gilt `feature.version` (hier `1`) und `enabled`: Bei `enabled: false` wird der Knopf nicht gezeigt.

## Zustand

`GET /api/v1/assistant`

```json
{
  "ok": true,
  "feature": { "version": 1, "stage": 1, "maxSteps": 16, "questionMaxChars": 4000 },
  "enabled": true,
  "ready": true,
  "reason": null,
  "provider": "anthropic", "providerName": "Claude (Anthropic)",
  "model": "<Kennung>", "modelName": "<Name>", "effort": "medium",
  "budget": { "…": "siehe Budget" },
  "activeRunId": null
}
```

`reason` ist bei `ready: false` einer der Codes `disabled`, `ai_off`, `no_provider`, `no_model`, `model_gone`, `budget`.
Für die Karten aus K7: `budget` → „Limit ändern“ und „Handbuch öffnen“, `no_provider` → „Anbieter einrichten“
(`/settings/ki`). `budget` steht hier schon, wenn der
Rest des Limits die erste Anfrage der kleinsten Frage nicht mehr deckt (`budget.assistant.level` kann dann noch `warn` oder
`ok` sein). Bei OpenRouter gilt das nur, solange die Modellliste mit den Preisen im Zwischenspeicher liegt. `model_gone` erscheint hier nur, wenn die Modellliste gerade im Zwischenspeicher liegt.

### Zustand in der Seite

`require('services/assistant').pageState(userId)` → `{ enabled, activeRunId }`, synchron und ohne Entschlüsseln, für
`middleware/locals.js`. `enabled` = Schalter an **und** KI-Dienst an (`GC_AI=off` blendet den Knopf aus), `activeRunId` = laufender
Lauf dieser Person oder `null`. Ein ausgeschalteter Assistent braucht so keine zusätzliche Anfrage je Seite.

### Wiederaufnahme nach einem Seitenwechsel

`GET /api/v1/assistant/current` → `{ ok, conversation }`: das zuletzt benutzte Gespräch dieser Person mit allen Läufen
(Form wie `GET /conversations/:id`) oder `null`. Ein laufender Lauf steht darin mit `state: "running"` und `lastSeq`.
Danach mit `GET /runs/:id/events?after=<lastSeq>` weiterhören. Das geht in beliebig vielen Tabs gleichzeitig.
Ob die Leiste offen ist und wie breit sie ist, merkt sich die Oberfläche.

## Seitenkontext und Beispielfragen

Je **Frage** (nicht je Gespräch) darf `context` mitkommen, sonst nichts über die Seite:

```json
{ "page": "gateway_radio", "id": 3 }
```

`page` ist eine Kennung der festen Liste, `id` nur bei Seiten mit Objekt (Gateway) und wird geprüft. Freier Text oder
Seiteninhalt wird nicht angenommen (`invalid`, `field: "context"`).

| `page` | `id` | Seite |
|---|---|---|
| `dashboard`, `peers`, `gateways`, `routes`, `certificates`, `users`, `groups`, `directory`, `waf`, `security`, `logs`, `support_bundles`, `notifications`, `settings`, `settings_ai`, `settings_backup`, `settings_updates`, `settings_network`, `plugins`, `profile`, `other` | – | wie der Name |
| `gateway`, `gateway_features`, `gateway_net`, `gateway_inet`, `gateway_lte`, `gateway_dns`, `gateway_cache`, `gateway_radio`, `gateway_wlan`, `gateway_edge`, `gateway_mqtt`, `gateway_handbook` | Gateway | Gateway und Reiter (`/gateways#gw/<id>/<reiter>`) |

`GET /api/v1/assistant/suggestions?page=gateway_radio&id=3` →
`{ ok, context: { page, id, label: "Zuhause, Funk" }, questions: [{ id, text }] }`. `label` ist der Text für
„Du siehst: …“. Fragen (höchstens 4) kommen aus der festen Liste `assistant.q.<id>`, in der Sprache der Person. Fragen,
deren Bereich ausgeschaltet ist, fehlen.

## Fragen: Läufe

### `POST /api/v1/assistant/runs`

`{ question, conversationId?, context? }` → **202** `{ ok, conversationId, run }`. Ohne `conversationId` beginnt ein
neues Gespräch. Höchstens ein laufender Lauf je Person.

### Lauf (`run`)

```json
{
  "id": "run_…", "conversationId": "conv_…",
  "trigger": "chat",
  "state": "running",
  "question": "Warum meldet er den Router täglich weg?",
  "context": { "page": "gateway_radio", "id": 3, "label": "Zuhause, Funk" },
  "provider": "anthropic", "providerName": "Claude (Anthropic)", "model": "…", "effort": "medium",
  "steps": [
    { "n": 1, "tool": "zigbee_diagnosis", "label": "Zigbee-Diagnose von „Zuhause“", "state": "ok", "foreignText": true, "at": "…", "durationMs": 412 }
  ],
  "lookups": 3, "changes": 0, "maxSteps": 16,
  "answer": null,
  "findings": null,
  "error": null,
  "costCents": 4.2, "estimated": false,
  "createdAt": "…", "endedAt": null, "lastSeq": 5,
  "retryOf": null, "retriedBy": null
}
```

- `state`: `running` \| `done` \| `failed` \| `canceled`.
- `steps[].state`: `running` \| `ok` \| `failed` \| `refused` (vom Server abgelehnt). `lookups` zählt `ok`
  („3-mal nachgesehen, nichts geändert“), `changes` ist in Stufe 1 immer 0.
- `maxSteps`: so oft darf er je Frage nachsehen. `propose_plan` und `propose_order` zählen nicht dazu (eigene Grenze: 3 Versuche).
- `findings` (nur bei `failed`, `canceled`, sonst `null`): was ohne Antwort trotzdem gefunden wurde, in der Form von `answer`
  (Zwischentext der KI und alle gelesenen Quellen). Nie als Antwort anzeigen.
- Der Schritt `earlier` heißt „Vom vorigen Versuch übernommen“ (siehe `retry`). Er zählt nicht als Nachsehen.
- `error` (bei `failed`, `canceled`): `{ code, message, retryable, action }`, `message` ist übersetzt, `action` ist
  `retry` \| `limit` \| `provider` \| `model` \| `null` (welcher Knopf hilft).

| `error.code` | Bedeutung |
|---|---|
| `canceled` | von der Person abgebrochen |
| `session_ended` | die Sitzung wurde beendet |
| `disabled` | der Assistent wurde ausgeschaltet |
| `server_restarted` | der Server ist neu gestartet |
| `timeout` | der Anbieter oder der Lauf hat das Zeitlimit überschritten |
| `provider_unavailable` | Anbieter nicht erreichbar, überlastet oder Störung |
| `provider_auth` | der Schlüssel wurde abgelehnt |
| `provider_rejected` | der Anbieter hat die Anfrage abgelehnt |
| `refused` | das Modell hat die Antwort verweigert |
| `model_gone` | das Modell gibt es nicht mehr |
| `no_private_route` | OpenRouter hat keinen Anbieter ohne Datenspeicherung für dieses Modell |
| `answer_cut` | die Antwort passte nicht in das Ausgabelimit (kleinere Denkstufe wählen) |
| `answer_empty` | das Modell hat keinen Text geschrieben, auch nicht auf Nachfrage |
| `budget` | das Limit wurde während des Laufs erreicht |
| `internal` | unerwarteter Fehler |

- Kann ein alter Eintrag nicht mehr entschlüsselt werden (anderer Serverschlüssel), kommt er mit `unreadable: true`, leerer
  Frage und ohne Antwort.

Weitere Wege: `GET /runs/:id` → `{ ok, run }`. `POST /runs/:id/cancel` → `{ ok, run }` (bei beendeten Läufen
unverändert). `POST /runs/:id/retry` → 202 wie `POST /runs`: gleiche Frage und gleicher Seitenkontext mit den
**jetzigen** Einstellungen; der alte Lauf bekommt `retriedBy`. Was der alte Lauf (und der, den er selbst fortsetzte)
nachgesehen hat, geht im genauen Wortlaut von damals mit (Teil `earlier`), statt neu bezahlt zu werden, mit Quellen und
Zeitpunkt. Bedingungen, sonst wird neu nachgesehen: höchstens 15 Minuten alt, **derselbe Anbieter**, der Bereich ist noch
eingeschaltet, und es würde heute genauso ersetzt (gleiche Konten, Domains, Schalter und Gerätenamen, soweit sie ersetzt
werden; `Redactor.basis()`). `tainted` wird übernommen.

### Live-Fortschritt: `GET /api/v1/assistant/runs/:id/events?after=N`

Server-Sent Events. Jedes Ereignis hat eine laufende Nummer je Lauf (`id: 4`, dazu `seq` in den Daten). Zuerst kommt
alles mit `seq > N` nach, dann live. Beim automatischen Neuverbinden gilt der Kopf `Last-Event-ID`. Nach `end` schließt
der Server; ist der Lauf schon fertig, kommen die fehlenden Ereignisse und dann `end`.

| `event` | Daten |
|---|---|
| `started` | `{ seq, at }` |
| `thinking` | `{ seq, at, round }` – eine Anfrage beim Anbieter beginnt |
| `step` | `{ seq, at, step }` – Schritt begonnen oder beendet (gleiches `n` ersetzt den alten Stand) |
| `end` | `{ seq, at, run }` – der ganze Lauf mit Antwort oder Fehler |

Die Antwort erscheint am Stück, weil sie vor dem Anzeigen geprüft wird. Trennen der Verbindung bricht nichts ab.
Alle 25 Sekunden kommt eine Kommentarzeile. Endet die Sitzung, schließt der Server die Verbindung.

### Antwort (`answer`)

```json
{
  "blocks": [
    { "type": "p", "spans": [ { "text": "Sehr wahrscheinlich …", "bold": true }, { "text": " Danach …" }, { "source": 1 } ] },
    { "type": "h", "spans": [ { "text": "Das hilft" } ] },
    { "type": "ul", "items": [ [ { "text": "…" }, { "source": 2 } ] ] },
    { "type": "ol", "items": [ [ { "text": "…" } ] ] },
    { "type": "note", "title": "Vorher wissen", "spans": [ { "text": "…" } ] }
  ],
  "targets": [ { "id": "gateway_radio", "objectId": 3, "label": "Zur Zigbee-Diagnose", "href": "/gateways#gw/3/radio" } ],
  "sources": [
    { "n": 1, "kind": "tool", "title": "Zigbee-Diagnose von „Zuhause“", "at": "…", "target": { "…": "wie targets, oder null" } },
    { "n": 2, "kind": "handbook", "title": "Handbuch, Kapitel 5: Zigbee-Diagnose", "handbook": { "book": "guide", "section": "…" } }
  ],
  "text": "die Antwort als einfacher Text (Kopieren)",
  "truncated": false
}
```

Nur diese Blockarten, keine Links, keine Bilder, kein HTML: **Die Oberfläche setzt jeden `text` als Textknoten ein.**
Webadressen, die die KI schreibt, ersetzt der Server durch „[Link entfernt]“. `targets` (höchstens 3) stammen aus der
festen Liste, die KI nennt nur die Kennung; `href` baut der Server. Ein Zielknopf wechselt die Seite, das Gespräch
bleibt offen (`/current`). `sources` enthält nur Werkzeugergebnisse und Handbuchabschnitte, die in diesem Lauf wirklich
geholt wurden; erfundene Verweise werden gestrichen.

Ziele: `dashboard`, `peers`, `gateways`, `routes`, `certificates`, `users`, `logs`, `notifications`, `waf`, `security`, `plugins`,
`settings_ai`, `settings_updates`, `settings_backup`, `settings_network`, `settings_assistant` und mit Gateway `gateway`,
`gateway_features`, `gateway_net`, `gateway_inet`, `gateway_lte`, `gateway_dns`, `gateway_radio`.
Beschriftung: `assistant.target.<id>`.

### „Das wurde gesendet“: `GET /api/v1/assistant/runs/:id/sent`

```json
{
  "ok": true,
  "question": "Warum ist der Laptop von Kim seit gestern nicht im VPN?",
  "requests": [
    { "n": 1, "at": "…", "provider": "openrouter", "providerName": "OpenRouter", "model": "…", "effort": "medium", "via": "<Firma>", "outcome": "ok", "upTo": 4 }
  ],
  "parts": [
    { "n": 1, "role": "instructions", "text": "…" },
    { "n": 2, "role": "tools", "text": "…" },
    { "n": 3, "role": "question", "text": "Warum ist der Laptop von [Person-1] …" },
    { "n": 5, "role": "tool_result", "tool": "vpn_devices", "text": "…" }
  ],
  "mapping": [ { "kind": "person", "original": "Kim Muster", "placeholder": "[Person-1]" } ],
  "forwarding": "openrouter"
}
```

`question` ist hier wie überall die Frage, wie die Person sie geschrieben hat (Passwörter und Schlüssel als „[entfernt]“).
`parts` ist der tatsächliche Wortlaut in der Reihenfolge des Sendens, `requests[].upTo` sagt, bis zu welchem Teil die
jeweilige Anfrage reichte. `role`: `instructions`, `tools`, `history_question`, `history_answer`, `question` (mit dem
Seitenkontext), `tool_call` (was die KI verlangt hat; `tool` ist hier und in `steps` `"unknown"`, wenn es das Werkzeug nicht gibt), `assistant` (Zwischentext der KI), `tool_result`, `earlier` (Ergebnisse des vorigen Versuchs), `reminder` (Nachfrage des Servers nach einer Runde ohne Text). `via` nennt bei
OpenRouter die Firma, die die Anfrage bearbeitet hat (soweit OpenRouter sie nennt), `forwarding` ist dann `"openrouter"`
für den Hinweis `assistant.sent.openrouter`. Verschlüsselte Denkblöcke des Anbieters gehen unverändert an ihn zurück; sie
stehen nicht in der Liste, weil sie nur von ihm lesbar sind (`requests[].opaque: true`).
`mapping` enthält nur, was in diesem Lauf vorkam. `kind`: `person`, `email`, `ip_internal`, `ip_external`, `mac`, `domain`, `device`.

## Verlauf

| Route | Antwort |
|---|---|
| `GET /conversations?limit=50` | `{ conversations: [{ id, title, runs, createdAt, updatedAt, running }] }`, neueste zuerst |
| `GET /conversations/:id` | `{ conversation: { id, title, createdAt, updatedAt, runs: [run] } }` |
| `DELETE /conversations/:id` | löscht das Gespräch, bricht einen laufenden Lauf ab |
| `DELETE /conversations` | „Meinen Verlauf löschen“ → `{ deleted }` |

Nur für die eigene Person, auch andere Administratoren bekommen 404. Gelöscht wird sofort, sonst nach der eingestellten
Zahl von Tagen (je Lauf). Mit dem Konto verschwindet der Verlauf.

## Einstellungen

`GET /api/v1/assistant/settings`, `PUT /api/v1/assistant/settings` (nur die geänderten Felder; Antwort wie `GET`):

```json
{
  "ok": true,
  "settings": {
    "enabled": false,
    "provider": "anthropic",
    "model": "…", "effort": "medium",
    "limitCents": 2000,
    "replaceDeviceNames": false,
    "areas": { "gateways": true, "homenet": true, "domains": true, "messages": true, "people": false },
    "historyDays": 30,
    "perHour": 30,
    "openrouterStrict": true
  },
  "providers": [
    { "id": "anthropic", "name": "Claude (Anthropic)", "state": "ok", "model": "…", "effort": "medium" },
    { "id": "openai", "name": "ChatGPT (OpenAI)", "state": "no_key", "model": null, "effort": null }
  ],
  "areas": [ { "id": "handbook", "locked": true, "on": true, "label": "…", "hint": "…", "tools": ["handbook_search"] } ],
  "never": [ { "id": "vault", "label": "Tresor" } ],
  "limits": { "limitCents": { "min": 0, "max": 100000000 }, "historyDays": { "min": 1, "max": 365 }, "perHour": { "min": 1, "max": 500 } },
  "budget": { "…": "siehe Budget" },
  "aiEnabled": true
}
```

- `provider`: `anthropic` \| `openai` \| `gemini` \| `openrouter`. Unabhängig vom Standard-Anbieter der Plugins, die lokale KI
  gibt es hier nicht. Der Schlüssel kommt aus „KI-Anbieter“ (`/settings/ki`). `providers[].state`: `ok`, `no_key`,
  `key_unreadable`, `off` (dort ausgeschaltet).
- `model` und `effort` gelten für `provider`; je Anbieter wird die letzte Wahl gemerkt. Beim Speichern prüft der Server
  Modell und Stufe gegen die Modellliste (`model_gone`, `effort_invalid`). `effort: null` = Voreinstellung.
- Wird ein Anbieter gewählt, für den noch nichts gemerkt ist, trägt der Server den Vorschlag ein (siehe Modelle). Ist
  keiner ableitbar, bleibt `model: null` und die Person wählt.
- `handbook` ist immer an, ein anderer Wert ist `invalid`.
- Ausschalten bricht laufende Läufe sofort ab.

### Modelle: `GET /api/v1/assistant/providers/:id/models[?refresh=1]`

```json
{
  "ok": true, "provider": "openrouter", "fetchedAt": "…",
  "models": [
    { "id": "…", "name": "…", "maker": "…", "price": { "input": 3, "output": 15, "estimated": false },
      "efforts": ["low", "medium", "high"], "effortDefault": "medium", "contextTokens": 200000, "deprecated": false }
  ],
  "suggested": "…", "selected": "…", "selectedMissing": false
}
```

Die Liste kommt vom Anbieter mit dem hinterlegten Schlüssel (eine Stunde zwischengespeichert, gemeinsam mit
„KI-Anbieter“) und enthält nur Modelle, die Gespräche mit Werkzeugen können. `price` in US-Dollar je Million Tokens;
`estimated: true` = Vorgabewert. `efforts` ist aufsteigend geordnet, **leer = das Modell kennt keine Stufen, Regler
ausblenden**. `effortDefault` ist `medium`, sonst die mittlere Stufe. Stufen: `none`, `minimal`, `low`, `medium`, `high`,
`xhigh`, `max` (`assistant.effort.<stufe>`). `selectedMissing: true` = das gewählte Modell steht nicht mehr in der Liste.
Fehler: 409 `no_provider`, 502 `provider_error`.

`suggested`: das in „KI-Anbieter“ gewählte Textmodell, wenn es Werkzeuge kann, sonst nach Regeln der Anbieterdatei
(neueste Reihe, mittlere Größe). Bei OpenRouter gibt es ohne diese Wahl keinen Vorschlag.

### Woher Werkzeug- und Stufenangaben kommen (Stand der Dokumentation Dezember 2026)

| Anbieter | Schnittstelle | Werkzeugfähig | Stufen | Zurückschicken |
|---|---|---|---|---|
| Anthropic | Messages API, `output_config.effort`, Denken adaptiv | alle Modelle der Liste | `capabilities.effort` der Modellliste | `thinking`-Blöcke unverändert, Verlauf nur anhängen |
| OpenAI | Responses API (`store: false`), `reasoning.effort` | Regeln nach Modellreihe | Regeln nach Modellreihe (die Liste nennt sie nicht) | alle `output`-Elemente samt `reasoning` |
| Gemini | `generateContent`, `thinkingLevel` (2.5: `thinkingBudget`) | Regeln nach Modellreihe | Regeln nach Modellreihe | `parts` samt `thoughtSignature` und `functionCall.id` |
| OpenRouter | Chat Completions, `reasoning.effort` | `supported_parameters` enthält `tools` | `reasoning.supported_efforts` | Antwortnachricht samt `reasoning_details` |

OpenAI verlangt für neue Modelle bei Werkzeugen die Responses API; die Wege `extract` und `generate` der Plugins bleiben
bei Chat Completions.

**OpenRouter** reicht Anfragen an weitere Firmen durch. Voreinstellung (`openrouterStrict: true`): nur Anbieter ohne
Datensammlung und ohne Datenspeicherung (`provider: { data_collection: "deny", zdr: true }`). Findet OpenRouter dafür
niemanden, endet der Lauf mit `no_private_route`. `zdr` lässt nach der Dokumentation auch Endpunkte zu, die nur zur
Missbrauchsabwehr speichern, solange im OpenRouter-Konto nicht „ZDR only“ eingestellt ist. Mit `false` gelten nur noch die Einstellungen im OpenRouter-Konto.

## Budget: zwei Töpfe

Die Kosten des Assistenten zählen nur gegen sein eigenes Limit (Vorgabe 20,00 €, frei einstellbar; 0 = keine bezahlten
Anfragen, kostenlose Modelle gehen), nicht gegen das Budget der Plugins, und umgekehrt. `GET /api/v1/ai`, `/ai/usage` und
`/ai/requests` rechnen den Assistenten heraus, ihre Zahlen bleiben wie bisher.

```json
{
  "month": "2026-12",
  "assistant": { "limitCents": 2000, "usedCents": 184, "estimated": true, "level": "ok" },
  "plugins": { "limitCents": 1000, "usedCents": 310 },
  "maxTotalCents": 3000
}
```

`GET /api/v1/assistant/budget` liefert dasselbe allein. `level`: `ok`, `warn` (ab 80 %), `full`. Vor jeder Anfrage wird der
höchste mögliche Preis als Zeile in `ai_requests` abgelegt (`outcome: "open"`; Eingabe geschätzt, Ausgabe bis zum Limit der
Denkstufe, Denk-Tokens zählen als Ausgabe) und nach der Antwort berichtigt. **Lieber zu viel als zu wenig:** Sagt niemand, was
eine Anfrage gekostet hat (abgebrochen, Zeitlimit, Verbindung weg, Antwort ohne Angabe, Neustart), bleibt der höchste Preis
stehen und gilt als geschätzt. Nennt der Anbieter bei einem Fehler Kosten oder Tokens, zählen sie. Nichts kostet nur, was vor
jeder Arbeit abgewiesen wurde (keine Verbindung, kein gültiges TLS-Zertifikat, eine Weiterleitung, 4xx, überlastet). Meldet
der Anbieter selbst einen Fehler (5xx oder eine Fehlerantwort) ohne Verbrauch, zählt höchstens die Eingabe.

Mitteilungen einmal im Monat: `assistant_budget_warning` (80 %) und `assistant_budget_reached` (100 %), Zeile
`assistant_budget` der Mitteilungen, getrennt von `ai_budget`.

## Handbuch

Funktioniert auch bei ausgeschaltetem Assistenten und ohne Anbieter („Das Handbuch kannst du weiter selbst durchsuchen“).

| Route | Antwort |
|---|---|
| `GET /handbook?lang=` | `{ lang, books: [{ id, title, version, chapters: [{ id, title, sections: [{ id, title, level }] }] }] }` |
| `GET /handbook/search?q=&lang=&limit=` | `{ q, results: [{ book, section, title, chapter, excerpt }] }` |
| `GET /handbook/section?book=&section=&lang=` | `{ section: { book, id, title, chapter, html, prev, next } }` |

`book`: `guide` (alle Dateien `NN-*.md` aus `docs/handbuch` bzw. `docs/guide`, neue Kapitel kommen von selbst dazu) oder `plugin:<id>` (Handbuch eines installierten
Plugins). `html` kommt aus dem sicheren Renderer der Handbücher und darf als HTML eingesetzt werden. Die Dateien liegen im
Image (`.dockerignore` nimmt sie ausdrücklich auf), es wird nichts aus dem Internet geladen. Nennt eine Überschrift ihren Anker
selbst (`### Kameras {#kameras}`), ist er die Kennung des Abschnitts und nie Teil des Textes. Kennungen von früher öffnen weiter.

## Werkzeugverzeichnis

`src/services/assistant/tools/`. Jeder Eintrag: `name`, `level`, `risk`, `area`, `foreignText`, `description`, `input` (Schema), `run()`.

- `level`: `read` \| `change` \| `critical` \| `locked`. Der Server führt nur `read` aus; andere sind nicht vorhanden, und
  ein Eintrag mit anderer Stufe würde beim Aufruf abgelehnt.
- `risk`: `none` \| `low` \| `medium` \| `high` (Stufe 1: immer `none`).
- `foreignText: true`: Das Ergebnis kann Text enthalten, den andere geschrieben haben. Der Lauf merkt sich das (`tainted`).
- Jedes Werkzeug baut sein Ergebnis aus einer ausdrücklichen Feldauswahl. Kein Werkzeug schreibt, stößt eine Prüfung an
  oder ruft eine Adresse auf, die von der KI kommt.

| `name` | Bereich | Eingabe | Gibt heraus | Fremder Text |
|---|---|---|---|---|
| `handbook_search` | `handbook` | `query` | Buch, Abschnitt, Titel, Auszug | nein¹ |
| `handbook_read` | `handbook` | `book`, `section` | Titel, Kapitel, Text des Abschnitts (gekürzt) | nein¹ |
| `current_problems` | `messages` | – | Art, Schwere, seit wann, Name des Gateways, Domain, Fehlerart, Versionen | ja |
| `gateways_list` | `gateways` | – | Nummer, Name, online, letzter Kontakt, Version, Gerätetyp | ja |
| `gateway_selftest` | `gateways` | `gateway` | je Prüfung Ergebnis, Grund, Hinweise; ob ein fremder DHCP-Server da ist | nein |
| `zigbee_diagnosis` | `gateways` | `gateway` | letzter Stand, den der Server schon hat, mit Zeitpunkt und Alter: Note, Befunde, auffällige Geräte mit Raum, Kanal | ja |
| `dhcp_and_backup_line` | `homenet` | `gateway` | Stufe, Zustand, was fehlt, Ausfallschutz, Notleitung, Haus-Failover | nein |
| `dns_filter_status` | `homenet` | – | an/aus, Zahl der Profile, Summen heute, Störung | nein |
| `vpn_devices` | `people` | `filter?` | Gerät, Besitzer, verbunden, letzter Kontakt, App veraltet | ja |
| `routes_and_certificates` | `domains` | `filter?` | Domain, an/aus, Ziel-Gateway, Ablauf, Fehlerart | ja |
| `notifications_recent` | `messages` | `days?`, `topic?` | Art, Zeit, Dringlichkeit, Anzahl, Gateway; **nie** Titel oder Text | ja |
| `activity_and_errors` | `messages` | `days?`, `severity?` | Art, Zeit, Schwere, Häufigkeit, betroffenes Gateway, Gerät oder Domain, feste Fehlerkennung; **nie** der Text | ja |
| `plugins_status` | `messages` | – | Name, Version, Zustand, offene Einrichtungshinweise | ja |
| `versions_and_updates` | `messages` | – | installiert, verfügbar, letzte Prüfung | nein |

¹ Handbücher von Plugins stammen vom Plugin: Der Lauf wird dann ebenfalls als `tainted` vermerkt.

`zigbee_diagnosis` fragt das Gateway nicht. Der Server holt die Diagnose ohnehin alle 15 Minuten; genommen wird dieser Stand
oder der vom letzten Öffnen des Reiters „Funk“. Er liegt nur im Speicher: Nach einem Neustart sagt das Werkzeug, dass es noch
keinen gibt.

`filter` findet nur, was die KI schon sieht (Platzhalter, Gerätenamen). Ein echter Name oder eine Domain trifft nie, damit
niemand Namen durch Probieren bestätigen kann. Findet der Filter nichts, sagt das Ergebnis, dass das nicht „gibt es nicht“
heißt und ohne Filter erneut abzufragen ist. Namen von Objekten erscheinen nur, wenn ihr Bereich eingeschaltet ist, auch in
`current_problems`, `activity_and_errors`, `notifications_recent` und `versions_and_updates`. **Ausnahme:** Die Werkzeuge des
Bereichs „Heimnetz“ (`dhcp_and_backup_line`, `dns_filter_status`) nennen das Gateway auch bei ausgeschaltetem Bereich „Gateways“,
weil ihre Angaben ohne es nichts bedeuten.

### Freitext je Werkzeug

Was ein Werkzeug an Text weiterreicht, den nicht GateControl selbst geschrieben hat, und woher er stammt. Eingaben von
Personen und Geräten laufen durch das Ersetzen, bevor sie gekürzt oder in den festen Text des Werkzeugs gesetzt werden. Text aus
Paketen von Plugins bleibt nur unverändert, wenn das Paket von GateControl signiert ist (`signature: "trusted"`): Dann ist er für
alle gleich. Bei jedem anderen Plugin, auch bei fehlender oder unbekannter Signatur, wird er ersetzt wie eine Eingabe. Dessen
Handbuch bekommt statt sprechender Kennungen Nummern (`buch-3`, `12`), die nur der Server zurückübersetzt, und die Suche zählt
nur, was nach dem Ersetzen übrig bleibt. Schlüsselformen werden in allen Handbüchern entfernt.

| Werkzeug | Text von anderen | Herkunft |
|---|---|---|
| `handbook_search`, `handbook_read` | Handbücher der Plugins | Datei im Paket des Plugins; signiert: für alle gleich, sonst beliebig und ersetzt |
| `current_problems` | Gateway-Name, Domain | Eingabe eines Administrators |
| `gateways_list`, `gateway_selftest`, `dhcp_and_backup_line`, `dns_filter_status` | Gateway-Name | Eingabe eines Administrators |
| `zigbee_diagnosis` | Namen von Geräten, Räumen und Logikketten, Gateway-Name | Gateway (deCONZ, zigbee2mqtt) und Smart-Home-Plugin, eingegeben von Personen |
| `vpn_devices` | Gerätename; Besitzer immer als Platzhalter über die Kontonummer | Administrator, Person oder App |
| `routes_and_certificates` | Domain, Gateway-Name | Eingabe eines Administrators |
| `notifications_recent` | Gateway-Name; Kennung des Plugins, nur wenn es signiert und installiert ist | über die Nummer nachgeschlagen; Paket |
| `activity_and_errors` | Name von Gateway oder Gerät, Domain | über die Nummer in den Angaben nachgeschlagen |
| `plugins_status` | Name des Plugins, Titel der Einrichtungshinweise | Paket; signiert: für alle gleich, sonst beliebig und ersetzt |
| `versions_and_updates` | Name des Plugins, Gateway-Name | Paket bzw. Katalog; Administrator |

**Nie weitergereicht**, von keinem Werkzeug: `activity_log.message` und `.details` (Texte von Plugins, eingetippte Anmeldenamen,
Adressen, Mitteilungen von Administratoren), Titel und Text von `notifications`, Zeilen des Serverprotokolls, der Protokolle der
Plugins, des Zugriffsprotokolls und der Sitzungen, `last_error` der Zertifikate, Notizen und Beschreibungen, Modell- und
Herstellerangaben fremder Geräte.

Eine feste Liste (`tools/events.js`) sagt, welche Ereignisse mit eigenen Worten von GateControl (`push.type.<art>`) und dem Namen
des Objekts beschrieben werden (fehlt dort ein Text: `assistant.event.<art>`). Bei diesen Ereignissen wird der gespeicherte Text nach einer
festen Fehlerkennung durchsucht (`CAUSES`: `ENOSPC`, `ECONNREFUSED`, `ETIMEDOUT` …) und nur diese genannt. **Jede andere Art, auch jede neue, ist nur ihre Kennung, Zeit und Zahl.** Fehler im
Serverprotokoll erscheinen nur mit bekannter Kennung (`lg.code.<kennung>.title` oder dieselbe feste Liste), der Rest als Zahl.

Immer gesperrt (`never`, ohne Schalter): Tresor, Mails, Chats, Standorte, Kamerabilder, Schlüssel und Tokens.

## Ersetzen

`src/services/assistant/redact.js`, letzte Stelle vor dem Anbieter, angewandt auf jeden veränderlichen Wert: Frage,
Verlauf, Namen im Seitenkontext und die Werte in Werkzeugergebnissen. Um die Werte herum wird nur noch nach der Form von
Schlüsseln und Adressen gesucht, nie nach etwas, das dieses GateControl kennt.

| Was | Platzhalter |
|---|---|
| Anzeigename, seine Teile und Anmeldename aller GateControl-Benutzer, auch mitten in anderen Wörtern, in jeder Schrift, Groß- und Kleinschreibung und Umlaut-Schreibweise (ä/ae/a, ß/ss) | `[Person-n]` |
| E-Mail-Adressen | `[E-Mail-n]` |
| IPv4 (auch `198-51-100-7`), IPv6 in jeder Schreibweise, Netze | `[Adresse-intern-n]`, `[Adresse-extern-n]` |
| MAC-Adressen, auch 8 Byte (Zigbee), mit jedem Trennzeichen oder ohne | `[MAC-n]` |
| Domains: alle von GateControl bekannten als Zeichenkette an jeder Stelle, dazu alles, was wie eine aussieht | `[Domain-n]` |
| Namen von Geräten, Räumen und Gateways, nur mit `replaceDeviceNames` | `[Gerät-n]` |
| Schlüssel, Tokens, PEM-Blöcke; nach „Passwort:“, „WLAN-Schlüssel:“, „key=“ und ähnlichen Wörtern (auch „Passwort (neu):“, „pass=“) der Rest der Zeile, ist er leer die nächste; „Passwort hunter2“ | `[entfernt]`, ohne Zuordnung |

- **Im Zweifel zu viel.** Kandidaten werden großzügig gesucht, ohne auf das Zeichen davor oder danach zu achten, und erst dann
  auf das zugeschnitten, was sie sind.
- Vorher bekommt der Text eine Form: Vollbreite-Zeichen werden normal, unsichtbare Zeichen verschwinden, `example[.]org` wird
  `example.org`.
- Erst ersetzen, dann kürzen, nie mitten durch einen Platzhalter.
- Folgt auf das Wort eine ganze Frage („Schlüssel: Wie erneuere ich den?“, ab drei Wörtern, ohne Ziffern), bleibt sie stehen.
- Versionsfelder geben nur zwei oder drei Zahlen heraus, dahinter höchstens `-rc`, `-beta`, `-alpha` oder `-dev` mit Zahlen. Vier
  Zahlen könnten eine Adresse sein; Felder mit solchen Versionen (deCONZ, Firmware) gibt kein Werkzeug heraus.
- Antworten der KI im Verlauf: Ersetzt werden nur Namen von Konten, die es damals noch nicht gab. Alles andere sind ihre eigenen Wörter.
- Personenfelder der Werkzeuge gehen über die Kontonummer, nicht über die Textsuche.
- Derselbe Wert bekommt im ganzen Gespräch denselben Platzhalter, auch nach einem Anbieterwechsel.
- Ein eingetippter Platzhalter („[Person-1]“) wird zu „(Person 1)“ und zeigt auf niemanden.
- In den Handbüchern wird nichts ersetzt. Gesucht wird mit dem Platzhalter, nie mit dem echten Namen.
- Rückersetzt wird nur für die Anzeige der Antwort. Gespeichert werden der gesendete Wortlaut, die Frage im Original (ohne
  Passwörter und Schlüssel) und die Zuordnung, alles verschlüsselt. Das Original sieht nur die Person selbst.
- Steckt ein Name in einem Wort, das GateControl selbst benutzt („Benutzer“ bei einem Ben), bleibt das Wort. Namen aus zwei
  Buchstaben werden nur als ganzes Wort ersetzt, in Schriften ohne Groß- und Kleinschreibung jeder Name überall.
- Allgemeine Rollenwörter als Anmeldename (`admin`, `administrator`, `root`) werden nicht ersetzt: Sie nennen keine Person und
  kommen in jedem Handbuchkapitel vor.
- **Nicht ersetzt:** Namen von Menschen ohne GateControl-Konto, auch in Geräte- und Raumnamen („Annas Zimmer“), Gerätetypen,
  Uhrzeiten, Zustände, Versionen. Mit `replaceDeviceNames` gehen auch Geräte- und Raumnamen nicht hinaus, soweit GateControl sie
  kennt. Text für die Oberfläche: `assistant.sent.not_replaced`.

## Anbieterwechsel im Gespräch

Der neue Anbieter bekommt den bisherigen Verlauf nur als ersetzten Text (Fragen und Antworten), ohne Werkzeugergebnisse
und ohne anbietereigene Blöcke. Das gilt auch ohne Wechsel zwischen zwei Fragen; innerhalb eines Laufs gehen die Blöcke
des Anbieters unverändert zurück.

## Ablauf eines Laufs

Auslöser (`trigger`, in Stufe 1 nur `chat`) → Prüfungen → Nachsehen, bis zu 16-mal (jeder Werkzeugaufruf zählt, Vorlegen nicht) →
Antwort prüfen → speichern. Zeitlimit 10 Minuten je Lauf, 280 Sekunden je Anfrage. Sitzung und
Schalter werden vor jeder Anfrage und laufend geprüft. Nach einem Neustart stehen offene Läufe auf `failed` /
`server_restarted`.

**Eine Frage, die Geld gekostet hat, endet mit einer Antwort**, solange Zeit und Limit reichen:

- Ab 4 übrigen Aufrufen steht im letzten Ergebnis, wie viele es noch sind, bei 0, dass jetzt die Antwort kommen muss. Der Hinweis
  steht **im** Ergebnis (nach `</daten>`), nie als eigener Text dahinter: Danach beenden Modelle ihre Runde gern ohne Antwort.
- Werkzeuge bleiben dabei angeboten (`tool_choice: auto`), damit `propose_plan` und `propose_order` noch gehen und der
  Zwischenspeicher des Anbieters gilt. Erst wenn eine Runde nur noch Abgelehntes verlangt oder weniger als 150 Sekunden bleiben,
  geht die nächste ohne Werkzeuge hinaus (`none`).
- Kommt eine Runde ohne Text (leer oder nur Denkschritte), fragt der Server **genau einmal** nach: neue Nachricht am Ende, ohne
  Werkzeuge. Die stumme Runde bleibt aus dem Verlauf, sonst ändert sich daran nichts. War das Ausgabelimit mit Denken verbraucht,
  geht die Nachfrage mit Stufe `low` hinaus.
- Schrieb die KI zu einem vorgelegten Plan oder Auftrag schon einen Text, ist er die Antwort. Schrieb sie gar nichts, sagt der
  Server, dass der Vorschlag da ist (`assistant.answer_offered`).
- Bleibt es still: `answer_empty` bzw. `answer_cut`, dazu `findings`.

Jede dieser Anfragen reserviert und zählt gegen das Limit wie jede andere.

**Befehle** schreibt die KI nicht ab. Sie verweist auf die Quelle, und das Handbuch in der Seitenleiste zeigt den Abschnitt vom Server
mit einem Knopf „Kopieren“ je Befehl. Damit stammt kein kopierter Befehl aus Modelltext, und Webadressen bleiben dort gesperrt.

Aktivitätsprotokoll: `assistant_run` mit Quelle `assistant` und den Angaben `actor: "assistant"`, `onBehalfOf`, `trigger`, `outcome`,
`lookups`, `changes: 0`, `tools`, `provider`, `model`, `effort`, `costCents`. Nie Frage oder Antwort. `assistant_settings_changed` bei
Einstellungen, `assistant_history_deleted` beim Löschen des ganzen Verlaufs. Im Protokoll des KI-Dienstes (`ai_requests`) steht
der Aufrufer `core:assistant`, Art `chat`, nur Metadaten.

## Datenmodell (Migration 176)

| Tabelle | Spalten |
|---|---|
| `assistant_conversations` | `id`, `user_id` (→ `users`, löscht mit), `title_encrypted`, `map_encrypted` (Zuordnung), `created_at`, `updated_at` |
| `assistant_runs` | `id`, `conversation_id` (löscht mit), `user_id`, `trigger`, `state`, `error_code`, `provider`, `model`, `effort`, `lookups`, `tainted`, `cost_microcents`, `estimated`, `data_encrypted` (ersetzter Wortlaut, Schritte, Antwort, Ereignisse), `created_at`, `ended_at` |

Verschlüsselt mit dem Serverschlüssel (`utils/crypto`). Nicht in Sicherungen: weder im Export noch in der Datenbankkopie vor
Migrationen. Beim Einspielen einer Sicherung wird der Verlauf gelöscht, weil Benutzernummern wechseln können.
Einstellungen: `settings`-Zeilen `assistant.*`.

## Texte vom Server (i18n)

`assistant.err.*` (API-Fehler), `assistant.run_err.*` (Lauf-Fehler), `assistant.step.*` (Schritte), `assistant.tool.*` (kurzer Name je Werkzeug, auch `unknown`), `assistant.target.*`, `assistant.page.*`,
`assistant.q.*` (Beispielfragen), `assistant.area.*` und `assistant.area.*_hint`, `assistant.never.*`, `assistant.effort.*`,
`assistant.sent.openrouter`, `assistant.sent.not_replaced`, `assistant.link_removed`, `push.type.assistant_budget_warning`, `push.type.assistant_budget_reached`,
`st.event.assistant_budget`. Texte der Oberfläche legt die Oberfläche unter `assistant.ui.*` an.

## Vorbereitet für später

Stufe, Risiko und Bereich je Werkzeug, Lauf im Server mit Auslöser, Schritten, Budget, Zeitlimit und Abbruch, eigener Name
im Protokoll mit „im Auftrag von“, eigene begrenzte Rechte, Vermerk `tainted`. Bewusst **nicht** gebaut: Pläne, Freigaben,
Zeitplan, Start durch Meldungen, Schalter „Selbstständig“, Tageslimit, Ruhezeiten, Zurückrollen, Nachtbericht.
