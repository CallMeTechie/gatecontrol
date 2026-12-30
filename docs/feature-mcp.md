# Zugang für Claude Code (MCP) – Vertrag

Claude Code auf einem Linux-Rechner mit GateControl-Agent verwaltet GateControl: nachsehen und „nur im VPN“ allein, alles nach außen oder schwer
Umkehrbare erst nach Bestätigung am Handy, auf Wunsch zeitlich begrenzt ohne Rückfragen. Nach dem Update ist alles **aus**. Lizenz: `api_tokens`.

| Teil | Inhalt | Stand |
|---|---|---|
| A | dieser Vertrag, `src/utils/principal.js` | **vorhanden** |
| B | Zugänge, Anfragen, Bestätigung, Not-Aus (`src/services/mcp/`, `src/routes/api/mcp.js`, Migration 185), noch ohne Eingang und ohne Funktionen | **vorhanden** |
| C | Verzeichnis der Funktionen mit Wirkung, zuerst alles Lesende | geplant |
| D | Eingang `/mcp`, Lesen, Oberfläche „Claude Code“ | geplant |
| E, F | Ändern mit Bestätigung und Rückgängig, dann die übrigen Funktionen | geplant |
| G | Vollzugriff auf Zeit | geplant |
| H | Funktionen der Plugins | geplant |

Was als geplant gekennzeichnet ist, gibt es noch nicht. Der Agent (`gatecontrol-linux-agent`) baut auf „Agent und Server“ auf; dieser Abschnitt ist mit A fest,
Änderungen daran nur noch ergänzend.

## Grundsätze

1. **Die Grenzen gehören dem Menschen.** Einstellungen des Zugangs, Anfragen entscheiden, Vollzugriff und Aufheben des Not-Aus gehen nur in einer angemeldeten Browser-Sitzung.
   Kein Weg des Zugangs führt dorthin: nicht das Verzeichnis, nicht der Plugin-Weg, nicht mehrere Schritte zusammen, nicht die normale API.
2. **Unbekannt heißt fragen**, auch bei GET und auch im Vollzugriff.
3. **Geheimnisse gehen nie an das Modell.** Es kann sie setzen und erneuern, lesen kann es sie nicht.
4. **Bestätigt wird genau das, was dasteht**, einmal, und nur wenn sich seitdem nichts geändert hat.
5. **Höchstens die Rechte der Person**, der der Zugang gehört, bei jedem Schritt neu geprüft.
6. **Der Text in der Bestätigung kommt vom Server.** Worte des Modells stehen getrennt und gekennzeichnet.
7. Hinweise an den Client (`readOnlyHint`, Rechte-Regeln in Claude Code, Rückfragen im Terminal) sind Bequemlichkeit, nie Schutz.

## Wer ruft an (Teil A)

`src/utils/principal.js` ist die eine Stelle, die das für die Wächter der Verwaltungs-API beantwortet:

| `principal(req).kind` | Wer | gesetzt von |
|---|---|---|
| `person` | angemeldete Browser-Sitzung, `userId` | `requireAuth`, Konto je Anfrage geprüft |
| `token` | API-Schlüssel oder Gerät, `tokenId`, `userId` (Besitzer), `peerId`, `scopes` | `requireAuth`, Bereich je Anfrage geprüft |
| `none` | niemand | – |

`personId(req)` ist die Kennung der angemeldeten Person, sonst `null`; „nur mit Browser-Sitzung“ heißt `personId(req) === null` → ablehnen. `isToken(req)` steht dort, wo ein Schlüssel
ausgeschlossen ist. `principal` prüft und entscheidet selbst nichts, und nichts aus Kopfzeilen, Adresse oder Körper geht hinein.

Der Umbau ändert keine Antwort. `tests/api_access.test.js` ruft jeden Endpunkt mit Administrator, Administrator ohne CSRF-Token, Mitglied, einem Schlüssel je Bereich und ohne Anmeldung auf und
vergleicht mit `tests/fixtures/api-access.json`; die Datei entstand mit dem Code **vor** dem Umbau. Kein Handler arbeitet dabei wirklich (`tests/helpers/apiAccess.js`).
Neue Endpunkte brauchen dort keinen Eintrag, ein **geänderter** Zugang wird rot.

Gemessen damit (alle Lizenzmerkmale an): 661 Verwaltungs-Endpunkte in 42 Bereichen, 246 davon GET; 473 lassen nur eine Browser-Sitzung zu (162 GET), 188 auch einen Schlüssel mit `full-access`.

### Was Claude später ist (Teil D und E)

Ein vierter Wert `claude` mit `accessId`, `userId` und `requestId`. Setzen kann ihn nur der interne Verteiler, über eine `WeakMap` je Anfrage im selben Modul, nicht über ein Feld an `req`.
Die Folgen sind absichtlich ungleich:

- `personId(req)` ist für Claude `null`. Jeder Wächter „nur Browser-Sitzung“ lehnt also ab, bis er es ausdrücklich anders weiß. Vergisst man einen, ist zu wenig möglich, nie zu viel.
- `isToken(req)` ist für Claude `false`. Der CSRF-Schutz greift also, und wo nur Schlüssel ausgeschlossen sind, käme Claude durch. Deshalb darf **nur** der Verteiler einen Handler so aufrufen,
  und nur für eine Funktion aus dem Verzeichnis, deren Stufe gerade geprüft ist.

**Voraussetzung für E:** rund 130 Zeilen in 41 Dateien der Verwaltungs-API und dazu `confirmIdentity`, `gatewaySsh/access` und `twoFactorPolicy` lesen `req.session.userId` als **handelnde** Person, nicht als
Wächter. Ohne Sitzung brechen sie ab. Sie werden je Bereich umgestellt, wenn seine Funktionen dazukommen (C, E, F). Eine Browser-Sitzung wird nicht nachgeahmt.

## Zugang (Teil B)

Code: `services/mcp/` mit `stage.js` (Stufe, rein), `store.js` (Tabellen), `accesses.js`, `requests.js` (Ablauf), `notices.js`, `functions.js` (Verzeichnis, bis C leer) und `index.js`.
Tests: `tests/mcp_stage.test.js`, `tests/mcp_requests.test.js`.

Ein Zugang gilt für **eine Person, einen Rechner, ein Konto** auf diesem Rechner. Anlegen kann ihn nur eine Person mit Rolle Administrator für einen Rechner, der ihr gehört oder keinem anderen,
und nur mit einem Faktor, der schon zählt.

| Bereich `area` | Inhalt | wählbar | Vorgabe |
|---|---|---|---|
| `read` | Nachsehen: Zustand, Listen, Protokolle | allein, fragen, aus | allein |
| `vpn_own` | Freigeben und Webadressen, nur im VPN, nur für diesen Rechner | allein, fragen, aus | allein |
| `outward` | Ins Internet öffnen | allein, fragen, aus | fragen |
| `devices` | Geräte und Gateways | allein, fragen, aus | fragen |
| `home` | Heimnetz | allein, fragen, aus | fragen |
| `plugins` | Plugins und Smarthome | allein, fragen, aus | fragen |
| `maintenance` | Sicherungen und Updates | fragen, aus | fragen |
| `people` | Personen und Anmeldung | fragen, aus | fragen |
| `personal` | Persönliche Inhalte: E-Mails, Chats, Tresor, Standorte, Kamerabilder | fragen, aus | **aus** |

Ein Zugang ist **unwirksam**, sobald eines davon nicht stimmt: eingeschaltet, kein Not-Aus, Person aktiv und Administrator, Rechner und sein Gerätetoken vorhanden, Lizenzmerkmal da.
Geprüft wird je Aufruf und vor jedem Schritt. Wird eine Sicherung eingespielt, sind danach alle Zugänge aus, offene Anfragen verworfen und jeder Vollzugriff beendet.

**Ändert eine andere Person die Anmeldung der Person, der der Zugang gehört** (Passwort, 2FA, Passkeys, E-Mail-Adresse), gehen ihre Zugänge aus. Siehe „Umweg über einen neuen Administrator“.

### Tabellen

| Tabelle | Felder |
|---|---|
| `mcp_accesses` | id, owner_user_id, peer_id, account, enabled, areas (JSON), created_at, last_used_at, revoked_at |
| `mcp_requests` | id, access_id, owner_user_id, state, stage, digest, content (Prüfwert „dieselbe Sache“), catalog_version, reason, request_key, created_at, expires_at, decided_at, decided_by, decided_name, method, via, code, started_at, ended_at |
| `mcp_request_steps` | request_id, n, function, effect, params, secret, before, texts, state, code, result. Geheime Parameter liegen verschlüsselt und werden mit dem Ende der Anfrage gelöscht |
| `mcp_tokens` (D) | hash, access_id, peer_ip, expires_at |
| `mcp_reads` (D) | access_id, Stunde, function, Anzahl (kein Inhalt) |
| `mcp_full` (G) | id, access_id, by_user, started_at, ends_at, ended_reason, backup_id, counts |

Sie stehen in keiner Sicherung und werden aus der Kopie der Datenbank vor einer Migration entfernt. Wird der Rechner oder die Person gelöscht, bleibt die Zeile ohne Bezug und wirkt nicht mehr.
Das Gerätetoken steht nicht darin: In D zählt, dass das Token des Aufrufs zu genau diesem Rechner gehört.

Freigaben (`publish`) benutzen dieselben Zugänge und Anfragen.

## Stufe einer Funktion (Teil B und C)

Das Verzeichnis hat je Funktion einen Eintrag:

```
{ id, method, route, area, effect, params, secretIn, secretOut, before, undo, always, title, lines }
```

`effect`: `read`, `vpn_own`, `change`, `outward`, `hard` (schwer umkehrbar), `identity`, `personal`. Das Ergebnis der Prüfung ist `alone`, `ask` oder `refuse`. Jede Regel kann nur strenger machen:

1. Das Modell nennt **Kennung und Parameter**, nie einen Pfad. Der Server baut den Pfad und kodiert jeden Teil.
2. Gesperrte Funktion (nächster Abschnitt) → `refuse`.
3. Kein Eintrag → `unknown` → `ask`.
4. Unbekanntes Feld in den Parametern → Fehler.
5. Eintrag → feste Wirkung, dann `effectOf(params, before)`: verglichen wird der Zustand vorher und **nachher**, nicht nur das gesendete Feld (eine Route wird öffentlich, das Ziel einer öffentlichen
   Route ändert sich, die Anmeldung davor fällt weg, eine Zugriffsliste wird leer). Wirft sie einen Fehler → `ask`.
6. Bereich `aus` → `refuse`, sonst das Strengere aus Bereich und Wirkung.
7. Mehrere Schritte: die strengste Stufe gilt für alle, `refuse` bei einem heißt `refuse` für alle.
8. Vollzugriff hebt `ask` auf `alone`, aber nie bei `unknown`, `identity`, `personal` oder `always`.

`vpn_own` heißt: Ziel ist die VPN-Adresse genau dieses Rechners **und** es wird aus dem Internet nicht erreichbar. Jedes andere Ziel ist `change`, alles Öffentliche `outward`.

**`always`, auch im Vollzugriff:** Personen, Rollen, Anmeldung, API-Schlüssel und Gerätecodes; Sicherung einspielen oder herunterladen; Plugins installieren, aktualisieren, unsignierte erlauben;
Protokolle löschen; Türen, Alarm; VPN, Firewall, Notleitung, Adressvergabe, Update des Servers und alles, wobei der Weg zur Bestätigung selbst abreißen kann.

**Gesperrt, vor jeder Stufe:** alles unter `/api/v1/mcp`; `/profile` und `/settings/password` (die eigene Anmeldung samt `confirm/*`); Freigeben, Ausführen und Einstellen von Plänen und Aufträgen des
eingebauten Assistenten; Terminalsitzungen und deren Dateien; Regeln der Mitteilungszentrale für die Ereignisse dieses Zugangs. Letzteres, weil Claude sonst die eigenen Meldungen stummschalten könnte.
Die Sperre steht an zwei Stellen: im Verteiler und in den Handlern selbst (`personId`).

**Vollständigkeit:** Ein Test lädt die Router und wird rot, wenn ein Verwaltungs-Endpunkt weder Eintrag noch begründete Ausnahme hat. Ein zweiter ruft jede lesende Funktion mit gesetzten
Köder-Geheimnissen auf und sucht sie in der Antwort; Antworten werden Feld für Feld gebaut, nie durchgereicht.

## Anfragen und Bestätigung (Teil B)

| `state` | Bedeutung |
|---|---|
| `open` | wartet auf die Person |
| `approved`, `running` | freigegeben (mit `via: "rule"` ohne Rückfrage), läuft. Anfragen laufen nacheinander |
| `done` | alle Schritte erledigt |
| `failed` | ein Schritt ging nicht, an seiner Stelle gilt der Stand von vorher |
| `needs_attention` | bei einem Schritt ist nicht sicher, was gilt |
| `changed` | die Stelle ist nicht mehr wie gezeigt, nichts wurde geschrieben |
| `rejected`, `expired` | abgelehnt, niemand hat entschieden |
| `canceled` | abgebrochen, `code`: `stopped`, `off`, `identity`, `refused`, `restart`, `restored`, `digest` |

Zustand eines Schritts: `waiting`, `running`, `done`, `failed`, `attention`, `skipped`. Jeder Wechsel vergleicht den alten Zustand in der Datenbank.

- **Prüfsumme** über Zugang, Funktionen und Version des Verzeichnisses, Parameter in fester Form, Zustand vorher und Ablauf. Die Bestätigung gilt genau für sie: `reauth.begin(user, 'mcp:<Anfrage>:<Prüfsumme>')`.
- **Nur mit Passkey oder Code der 2FA-App**, der schon zählt, für jede Anfrage und für den Vollzugriff. Das Passwort allein genügt hier nie, strenger als bei `reauth.methodsFor`. Wer keinen zweiten
  Faktor hat, kann den Zugang nicht einrichten; die Oberfläche führt zu „Passkey einrichten“.
- **Nur die Person, der der Zugang gehört**, und nicht von der VPN-Adresse des Rechners, auf dem Claude läuft. Andere Administratoren sehen und stoppen, bestätigen aber nicht.
- Gültig 15 Minuten. Direkt vor jedem Schritt wird der Zustand mit dem gezeigten verglichen; weicht er ab: `changed`, nichts wird geschrieben.
- Einmal: `open → approved → running` je Wechsel nur einmal möglich. Startet der Server mitten in einem Schritt neu, sieht er nach, was gilt, und wiederholt nie. Freigegebenes, das noch nicht begonnen hat, verfällt dann.
- Die Stufe wird vor jedem Schritt neu bestimmt: Was seit der Freigabe ausgeschaltet wurde, läuft nicht mehr.
- `request_key` oder gleicher Inhalt liefert die offene Anfrage zurück. Höchstens 5 offene, 20 Mitteilungen je Stunde, nach drei Ablehnungen derselben Sache 1 Stunde Pause.
- „Lieber mit Anmeldung davor“ erzeugt eine **neue** Anfrage mit eigener Prüfsumme.
- Die Begründung des Modells: höchstens 200 Zeichen, ohne Steuer- und Richtungszeichen, als Textknoten. Geheime Eingaben erscheinen als „neuer Wert, verborgen“, Domains mit Umlauten zusätzlich als Punycode.
- Mitteilung aufs Handy nur an die Person des Zugangs, ohne Namen und Domains (Sperrbildschirm). Ablehnen geht dort direkt, bestätigen nur auf der Seite. Der Knopf „Ansehen“ kommt mit der Seite (D).

Die Seite „Freigaben“ des Assistenten bekommt dafür einen Reiter. Getrennt bleiben Richtlinie, Zähler und Protokollzeile: Der Zugang braucht den eingebauten Assistenten und dessen Anbieter nicht.

## Vollzugriff auf Zeit (Teil G)

`minutes` ist genau `15`, `60` (Vorgabe), `480` oder `1440`, alles andere 400. Höchstens 24 Stunden, kein Verlängern: Wer mehr will, schaltet neu ein und bestätigt neu.

- Einschalten mit Passkey oder Code, nicht von der VPN-Adresse des Rechners. Vorher eine Sicherung; scheitert sie, bleibt er aus.
- `ends_at` steht fest in der Datenbank und wird bei **jedem** Schritt geprüft, auch mitten in einer Anfrage. Ende auch bei Stopp, Neustart, Uhrensprung und wenn der Zugang unwirksam wird.
- Bremse über die ganze Laufzeit: Pause nach 30 Änderungen in 10 Minuten, 100 in 6 Stunden, 200 insgesamt; ins Internet 3 je Stunde, 10 insgesamt; Löschungen 5 je Stunde, 15 insgesamt. Weiter nur mit Bestätigung.
- Ab 8 Stunden alle 3 Stunden eine Meldung mit Zahl der Änderungen und „Beenden“, außerdem sofort bei jeder Öffnung ins Internet. Ohne ein Gerät, das Meldungen bekommt, sind 8 und 24 Stunden nicht wählbar.
- Weitere Sicherung alle 6 Stunden, wenn sich etwas geändert hat, und vor einer Löschung mehrerer Einträge. Die erste bleibt bis 7 Tage nach dem Ende.
- Rotes Band auf jeder Seite mit „Sofort beenden“, ohne Bestätigung.

## Endpunkte für Menschen (Teil B, D, G)

Basis `/api/v1/mcp`, nur Administrator-Sitzung, CSRF. Fehler wie überall `{ ok: false, code, error }`.

| Weg | Wirkung |
|---|---|
| `GET /` | Lizenz, Not-Aus, `factor` (hat die Person einen Faktor, der zählt?), Bereiche mit Auswahl und Vorgabe, Zugänge mit `problem` |
| `POST /accesses`, `PUT /accesses/:id`, `DELETE /accesses/:id` | Zugänge. Anlegen, einschalten und jede Lockerung eines Bereichs brauchen eine Bestätigung, Verschärfen und Ausschalten nicht |
| `GET /requests`, `GET /requests/:id` | Anfragen |
| `POST /requests/:id/confirm`, `POST /requests/:id/approve` `{ digest, confirmation }` | bestätigen |
| `POST /requests/:id/reject` | ablehnen, jeder Administrator, von überall |
| `POST /requests/:id/undo` (E) | zurücknehmen |
| `POST /accesses/confirm`, `POST /accesses/:id/confirm` | Bestätigung beginnen, mit demselben Körper wie danach. Sie gilt nur für genau diese Änderung und den Stand, auf dem sie aufsetzt |
| `POST /accesses/:id/full` `{ minutes, confirmation }`, `DELETE /accesses/:id/full` (G) | Vollzugriff ein, aus |
| `POST /stop` | „Alles stoppen“, ohne Bestätigung |
| `POST /resume/confirm`, `POST /resume` `{ confirmation }` | wieder erlauben, nicht von einem Rechner mit Zugang |
| `GET /log` (D) | Protokoll |

`GET /requests?access=&state=open|closed&limit=`. Eine Anfrage trägt `can: { approve, reject }` und, wenn sie offen ist und diese Person hier nicht bestätigen kann, `whyNot`: `not_yours` oder `same_computer`.

| HTTP | `code` |
|---|---|
| 400 | `invalid` (`field`) |
| 403 | `confirm_required`, `confirm_failed`, `not_yours`, `same_computer`, `license` |
| 404 | `not_found` |
| 409 | `closed` (`state`, `by`, `at`), `expired`, `digest`, `exists`, `stopped`, `not_stopped`, `no_access`, `confirm_expired`, `confirm_unavailable` (`methods`) |
| 429 | `confirm_locked` |

Das Protokoll liegt in eigenen Tabellen. „Protokolle löschen“ in den Einstellungen leert es nicht.

## Eingang `/mcp` (Teil D)

`POST /mcp` am Verwaltungsnamen, ohne Sitzung. Aus dem Internet 404, geprüft in Caddy **und** in Node; Node verlangt zusätzlich, dass die Quelle die VPN-Adresse des Rechners ist, dem der Zugang gehört.

- Version `2026-07-28`: `server/discover` ist Pflicht, `_meta` in jeder Anfrage. `MCP-Protocol-Version`, `Mcp-Method` und `Mcp-Name` müssen da sein und zum Körper passen, sonst 400 mit `-32020`;
  fremde Version 400 mit `-32022` und `supported`; unbekannte Methode 404 mit `-32601`.
- Dazu `2025-11-25` für ältere Clients: `initialize` ohne Sitzungskennung. Claude Code spricht ab 2.1.323 die neue Version und fällt sonst auf die alte zurück.
- Fremder `Origin` 403, GET und DELETE 405, `Mcp-Session-Id` und `Last-Event-ID` werden übergangen.
- `tools/list` hat eine feste Reihenfolge und ist für alle Zugänge gleich; was erlaubt ist, sagt `gc_status`. So hängt die Liste nicht an einer Verbindung.

| Werkzeug | Aufgabe | Teil |
|---|---|---|
| `gc_status` | Überblick, eigener Zugang und seine Stufen | D |
| `gc_find` | Funktionen nach Wörtern suchen | D |
| `gc_describe` | Parameter, Wirkung, Rücknahme möglich? | D |
| `gc_read` | eine lesende Funktion ausführen | D |
| `gc_change` | Änderungen vorlegen: `steps[]`, `reason`, `request_key` (Pflicht) → Ergebnis oder Nummer der Anfrage | E |
| `gc_wait` | auf eine Anfrage warten | E |
| `gc_undo` | eine eigene Änderung zurücknehmen, gleiche Stufenprüfung | E |
| `gc_web_address` | Webadresse anlegen (dieselbe Funktion, bequemer) | E |
| `gc_shares` | eigene Freigaben zeigen und beenden | mit `publish` |

- `gc_change` wartet nie. `gc_wait` antwortet nach höchstens 100 Sekunden, Fortschritt alle 15: `waiting`, `done`, `rejected`, `expired`, `changed`, `failed`. Bricht der Strom ab, endet nur das Warten, nie die Anfrage.
- Nur die lesenden Werkzeuge und `gc_wait` tragen `readOnlyHint`. Einen so gekennzeichneten Aufruf kann Claude Code nach einem Abriss von selbst wiederholen. `request_key` ist Pflicht, damit auch ein wiederholtes `gc_change` nichts doppelt tut.
- Ergebnisse höchstens 40.000 Zeichen, mit Blättern. Über 50.000 legt Claude Code sie als Datei ab. Beschreibungen und `instructions` höchstens 4.096 Zeichen, das Wichtigste zuerst.
- Fehler in Parametern kommen als Ergebnis mit `isError`, damit das Modell sie berichtigen kann.
- **Nicht** über Rückfragen im Terminal bestätigen: Ein Hook kann sie beantworten.
- Die Aufgaben-Erweiterung (`io.modelcontextprotocol/tasks`) kann Claude Code ab 2.1.304. Sie kann `gc_wait` später ergänzen, Voraussetzung ist sie nicht.

## Agent und Server

Stabil ab Teil A, benutzbar ab Teil D. Der Agent hat dafür einen eigenen Socket `/run/gatecontrol-agent/claude.sock`, nur für `mcp`, `publish`, `unpublish` und `shares`. Das Konto liest er mit `SO_PEERCRED` und
nimmt es nie aus dem Auftrag. root und Systemkonten lehnt er ab. Der vorhandene `agent.sock` bleibt, wie er ist; Claude kommt nicht in die Gruppe `gatecontrol`, denn die darf `code`.

**Einrichten auf dem Rechner:** `claude mcp add --scope user gatecontrol -- gatecontrol-agent mcp`. Ein Schlüssel steht nirgends. Der Agent verbindet sich über die Hub-Adresse im VPN und prüft das Zertifikat gegen
den Namen von GateControl; DNS auf dem Rechner ändert er nicht.

### `POST /api/v1/client/mcp/token`

Mit dem Gerätetoken wie alle Aufrufe des Agenten (Bindung an den Rechner eingeschlossen). Körper `{ "account": "demo" }`, 1 bis 32 Zeichen, `^[a-z_][a-z0-9_-]*$`, nie `root`.

```json
{ "ok": true, "token": "gcm_…", "expiresAt": "2026-07-28T12:15:00Z", "accessId": 3, "path": "/mcp" }
```

| HTTP | `code` | Bedeutung für den Agenten |
|---|---|---|
| 400 | `invalid` | Konto nicht erlaubt |
| 403 | `no_access` | für dieses Konto gibt es keinen eingeschalteten Zugang: „In GateControl beim Rechner unter ‚Claude Code‘ einschalten“ |
| 403 | `stopped` | „Alles stoppen“ ist an |
| 403 | `license_required` | Lizenzmerkmal fehlt |
| 403 | `not_vpn` | nicht über das VPN gekommen |
| 404 | – | Server ohne diese Funktion |
| 429 | – | zu oft |

- `gcm_`-Schlüssel gelten 15 Minuten, nur für `/mcp` und die Freigaben, nur von der VPN-Adresse des Rechners. Die übrige API nimmt sie nicht an: `requireAuth` kennt nur `gc_`.
- Der Agent hält sie im Speicher und gibt sie nicht an Claude Code weiter. Bei 401 holt er **einmal** einen neuen und wiederholt den Aufruf.
- Er reicht Anfragen und Ströme unverändert durch, wertet keine Werkzeuge aus und entscheidet nichts. Schließt Claude Code die Eingabe, bricht er offene HTTP-Anfragen ab.
- Zwischen stdio und HTTP übersetzt er nur, was die Übertragungswege verlangen: Kopfzeilen aus dem Körper bilden, `notifications/cancelled` als Schließen des Stroms.

Die Befehle für Freigaben (`publish`, `unpublish`, `shares`) und ihre Endpunkte kommen als eigener Abschnitt mit dem Paket Freigaben; sie benutzen denselben Schlüssel.

**Grenze:** Der Server glaubt dem Agenten das Konto. root auf dem Rechner ist damit jedes Konto, und jedes Programm im selben Konto kann den Zugang mitbenutzen.

## Bedrohungen

| Angriff | Gegenmittel | Rest |
|---|---|---|
| versteckte Anweisung in Webseite, Paket, Gerätename, Protokoll | Stufen, Text der Bestätigung vom Server | im Vollzugriff wirksam bis zur Bremse |
| Claude liest Netzdaten und schickt sie weg | Schlüssel entfernt, persönliche Inhalte aus | Namen, Adressen und Netzaufbau sind lesbar |
| **Umweg über einen neuen Schlüssel:** Claude lässt sich einen API-Schlüssel mit `full-access` anlegen und ruft damit die normale API ohne Rückfragen auf (188 Funktionen) | Anlegen immer mit Bestätigung und deutlicher Warnung; der Schlüssel kommt nie ins Modell. `/api/v1/mcp` nimmt keine Schlüssel an | wer das bestätigt, gibt diese Rechte wirklich her |
| **Umweg über einen neuen Administrator:** Claude legt ein Konto an, meldet sich damit im Browser an, setzt Passkey und Passwort der Person zurück und bestätigt als sie | jeder Schritt braucht eine Bestätigung oder endet: Konto anlegen fragt immer, fremde Änderung an der Anmeldung schaltet die Zugänge aus, ein neuer Faktor zählt erst nach 24 Stunden, Passwort genügt nie | ein bestätigter neuer Administrator hat dessen volle Rechte in der Oberfläche |
| angemeldeter Browser auf demselben Rechner | Bestätigen von dieser VPN-Adresse gesperrt, Passkey nötig | andere Änderungen in dieser Sitzung gehen am Zugang vorbei. Rat: dort nicht als Administrator anmelden |
| Zustand ändert sich nach dem Zeigen | Vergleich direkt vor dem Schreiben | Wirkungen außerhalb, etwa DNS |
| zwei harmlose Schritte ergeben einen gefährlichen | Wirkung am Zustand danach | Verkettung über Bereiche |
| Programm im selben Konto | Zugang je Konto, Protokoll | nicht unterscheidbar |

## Quellen

MCP 2026-07-28: [Transport](https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/streamable-http), [Versionen](https://modelcontextprotocol.io/specification/2026-07-28/basic/versioning),
[Werkzeuge](https://modelcontextprotocol.io/specification/2026-07-28/server/tools). Claude Code: [MCP](https://code.claude.com/docs/en/mcp). Gelesen am 30.12.2026.
