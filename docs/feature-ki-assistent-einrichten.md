# KI-Assistent: neue Server einrichten – Vertrag

Status: **Paket 1** (Karte und Aktion „Webadresse anlegen, nur im VPN“), nach dem Update aus. Baut auf `docs/feature-ki-assistent.md` (Gespräch)
und `docs/feature-ki-assistent-plaene.md` (Pläne) auf; alles dort gilt weiter. **Paket 2** (Plan, der wartet, und Fernzugriff im selben Plan) steht im letzten Teil.

Ein Mensch bittet im Gespräch, einen neuen Server erreichbar zu machen. Die KI öffnet dafür **eine Karte**. Der Mensch füllt sie aus. Der
**Server** macht daraus ohne KI einen Plan, ein Mensch gibt ihn frei und bestätigt dabei **immer**, dass er es ist.

Code: `src/services/assistant/setup/` (Karte), `src/services/assistant/plans/actions/webhosts.js` und `place.js` (Aktion),
`src/routes/api/assistantSetup.js`, `public/js/assistant-setup.js`. Tests: `tests/assistant_setup*.test.js`, Browser `tests/e2e/scenarios/47-assistant-setup.js`.

## Grundsätze

- **Die KI öffnet nur eine Karte.** Sie wählt eine Vorlage und sagt, welcher Platzhalter in welches Feld gehört. Übernommen wird ein Wert
  nur, wenn der Mensch ihn in **diesem Gespräch selbst getippt** hat (`redactor.written(…).typed`). Alles andere bleibt ein leeres Feld.
- **Karteninhalt geht nie an die KI**, auch nicht in Folgefragen: nicht im Verlauf, nicht in Werkzeugergebnissen, nicht in „Das wurde gesendet“. Sie erfährt nur
  den Stand: „wartet auf Angaben“, „Angaben vollständig, Plan mit n Schritten vorgelegt“ oder „abgebrochen“.
  Was danach in GateControl **besteht**, sieht sie wie alles andere: Die angelegte Webadresse steht als Platzhalter in den Weiterleitungen, Ziel und Port stehen dort nicht.
- **Den Plan baut der Server** aus dem, was in der Karte steht. Kein Wort darin kommt von der KI.
- **Nur im VPN.** `external_enabled` ist immer ausdrücklich `false`, auch wenn die Domain eine andere Vorgabe hat. Offen ohne Anmeldung gibt es nicht.
- **Nie allein, nie von selbst vorgeschlagen:** Einrichten steht in `policy.NEVER_ALONE` und nie in `policy.SUGGESTED`.
- Zurückgenommen wird nur, was der Plan selbst angelegt hat, und nur unverändert.

## Werkzeug der KI: `ask_setup`

Angeboten nur, wenn der Bereich `hosts` („Webadressen anlegen“) auf „Fragen“ steht, der Not-Aus aus ist und die Person Administrator ist. Es ändert nichts und zählt nicht als Nachsehen, sondern wie `propose_plan` und `propose_order` als Vorlegen (höchstens 3 je Frage, auch noch wenn Nachsehen nicht mehr geht).

```json
{ "template": "server_web_remote", "domain": "[Domain-1]", "address": "[Adresse-intern-1]" }
```

| Feld | Bedeutung |
|---|---|
| `template` | `server_web` (nur Webadresse) oder `server_web_remote` (Webadresse, dazu Fernzugriff) |
| `domain`, `address` | Platzhalter genau wie erhalten. Fehlt etwas, bleibt das Feld weg |

- Höchstens eine Karte je Frage, und je Frage entweder eine Karte oder ein Plan.
- Ein Wert, den der Mensch nicht getippt hat, der keine Domain bzw. keine IPv4-Adresse ist, wird still zum leeren Feld.
- Antwort an die KI ist immer derselbe feste Satz, ohne Werte und ohne Hinweis, welche Felder leer blieben.
- `propose_plan` kennt die Aktion `host_create` **nicht** (Kennzeichen `card: true`). Sie entsteht nur aus einer Karte.

## Die Karte

Sie gehört zu dem Lauf, der sie geöffnet hat, und liegt in dessen verschlüsselten Daten. Nur wem das Gespräch gehört, sieht sie. Sie verfällt mit
dem Gespräch (gelöscht, nach der eingestellten Frist, beim Einspielen einer Sicherung) und ist in keiner Sicherung. Der **Plan** daraus überlebt das Gespräch
und ist für alle Administratoren sichtbar, wie jeder Plan.

`GET /assistant/runs/:id` hat zusätzlich `setup: null | { state }`. `planId` ist auch dann gesetzt, wenn der Plan aus der Karte stammt.

| `state` | Bedeutung |
|---|---|
| `open` | wartet auf Angaben |
| `planned` | es gibt einen Plan daraus (`planId`). Solange nichts davon gilt oder läuft, lässt sie sich noch ändern (`can.submit`) |
| `canceled` | abgebrochen, die Angaben sind gelöscht |

### API

Basis `/api/v1/assistant/runs/:id/setup`. **Nur angemeldete Administrator-Sitzung**, API-Tokens bekommen 403, `POST` braucht `X-CSRF-Token`. Eine fremde Karte ist 404.

| Weg | Wirkung |
|---|---|
| `GET /` | `{ setup }` |
| `POST /ports` `{ domain, address }` | „Nachsehen, was antwortet“: Das Gateway der Domain probiert acht häufige Ports. **Nur auf Knopfdruck eines Menschen**, nie ein Werkzeug der KI. `{ ports: [8080], asked: true }`, `asked: false`: das Gateway ließ sich nicht fragen |
| `POST /plan` `{ values }` | prüft alles und legt den Plan vor. **201** `{ setup, planId }`. Ein offener Plan desselben Gesprächs wird ersetzt |
| `POST /cancel` | nur aus `open` |

`values`: `{ domain, address, port, access: "vpn", name? }`, alles als Text, `port` auch als Zahl. Unbekannte Felder: 400.

```json
{
  "runId": "run_…", "template": "server_web_remote", "state": "open", "planId": null,
  "values": { "domain": "app.example.com", "address": "192.0.2.40", "port": "", "access": "vpn", "name": "" },
  "place": { "zone": "example.com", "gateway": "Zuhause" },
  "access": [ { "id": "vpn" } ], "later": ["login"],
  "remote": { "state": "ready", "text": "…", "href": "/plugins/gatecontrol-remote" },
  "blocked": null,
  "can": { "submit": true, "cancel": true }
}
```

- `place`: Domain und Gateway, zu denen die eingetragene Webadresse gehört; `null`, solange das nicht feststeht. Nur Anzeige: Das Gateway gehört zur Domain.
- `access` nennt, was jetzt wählbar ist, `later`, was angekündigt ist (kein Knopf). Mit Paket 4 rückt `login` nach `access`.
- `remote`: `null` bei `server_web`. `state`: `ready`, `missing` (Plugin fehlt), `disabled`, `old` (Plugin zu alt), `license`, `unavailable`. `href` führt auf die Seite, die weiterhilft. Alles andere als `ready` hält die Webadresse nicht auf.
- `blocked`: `null` oder `{ code, text }`, wenn gerade gar nichts vorgelegt werden kann (`stopped`, `area_off`).

### Fehler

`{ ok: false, code, error, … }`, `error` in der Sprache der Person.

| HTTP | `code` | Bedeutung |
|---|---|---|
| 400 | `invalid` | Anfrage falsch gebaut |
| 422 | `field` | Angabe fehlt oder stimmt nicht: `field`, `reason` |
| 422 | `not_ready` | die Angaben sind lesbar, aber so geht es nicht: `field`, `reason`, dazu `message` (`{ text, spans }`, Werte abgehoben wie im Plan), `holds` („Was gilt“) und `helps` („Das hilft“) |
| 404 | `not_found` | keine Karte, oder nicht deine |
| 409 | `busy` | die Frage läuft noch, oder die Karte wird gerade schon bearbeitet |
| 409 | `closed` | abgebrochen, oder aus dem Plan gilt oder läuft schon etwas |
| 409 | `stopped`, `area_off` | Not-Aus, Bereich oder Assistent aus |
| 409 | `room` | zu viele offene Pläne |
| 429 | `rate_limit` | zu oft nachgesehen: 6-mal je Minute und Person, `POST /ports` und `POST /plan` zusammen, auch „Als neuen Plan vorlegen“ (dort `too_soon`). Danach wird kein Port mehr gefragt, und die Antwort ist immer dieselbe |

`reason` bei `not_ready`: `host_domain_missing` (Domain fehlt in GateControl), `host_zone_no_gateway`, `host_zone_peer` (Domain zeigt auf ein VPN-Gerät statt auf ein Gateway), `host_net` (Adresse nicht im Heimnetz des Gateways), `host_net_missing` (Gateway hat sein Netz noch nicht gemeldet),
`host_own` (Adresse gehört GateControl oder einem Gateway), `host_name_own` (Name gehört GateControl selbst), `host_exists`, `host_unverified`, `host_refused`, `host_limit` (Lizenz), `service`.

## Aktion `host_create`

| | |
|---|---|
| Bereich | `hosts`, „Webadressen anlegen“, Vorgabe **aus**. Einspielen einer Sicherung stellt ihn wie alle auf „Aus“ |
| Risiko, Zurück | niedrig, ja |
| Bestätigung | `confirm: "always"` |
| Parameter | `{ zone, sub, lan, port }`. `zone` ist die Nummer der Domain. Der Name für den Fernzugriff bleibt in der Karte |
| Weg im Code | `hosts.create(zone, { subdomain, lan_host, entries, external_enabled: false })` |
| Verglichen vor dem Schritt | Domain, ihr Gateway, und dass es die Webadresse noch nicht gibt |
| Verglichen vor der Rücknahme | der ganze Host mit seinen Einträgen, Anmeldung, Zugriffslisten und Zugriffszeiten, als Prüfsumme; laufende Messwerte zählen nicht |

**Vorprüfung** (beim Vorlegen und direkt vor dem Schritt):

- Domain in GateControl eingetragen, mit einem Gateway oder Gateway-Verbund; der Name frei und erlaubt. Dieselbe Prüfung wie beim Klick im Portal (`hosts.checkCreate`).
- Lizenz: `http_routes`, `gateway_http_targets`, bei einem Verbund `gateway_pool_failover` (`routeLicense.mayCreateHost`). `hosts.create` prüft keine.
- Ziel ist eine IPv4-Adresse **im Heimnetz des Gateways dieser Domain** (`telemetry.lan_subnets`; bei einem Verbund in dem jedes Gateways, das eines meldet). Meldet keines ein Netz, wird nichts vorgelegt und nichts geprüft (`host_net_missing`). Das innere Docker-Netz `172.17.0.0/16` zählt nur, wenn das Gateway es als sein Hauptnetz meldet.
- Nie GateControl selbst (eigene Schnittstellen, eigene Namen aufgelöst, öffentliche Adresse), nie ein Gateway oder eine seiner Zusatzadressen, nie das VPN-Netz, Loopback, Link-Local, Multicast, Netz- oder Rundrufadresse.
- Kann GateControl seine eigene Adresse im Heimnetz nicht feststellen (eigenes Container-Netz, oder die Namensauflösung antwortet nicht in 3 Sekunden), steht das als Hinweis `host_own_unknown` im Plan.
- Direkt vor dem Schreiben, ohne Warten dazwischen, noch einmal alles (`beforeWrite`, `env.still()`): Plan läuft noch, Not-Aus, Bereich, Assistent, Rolle, „Anhalten“, Domain und ihr Gateway wie im Plan, Name frei, Lizenz. Bei einer Abweichung wird nichts geschrieben.

**Hinweise im Plan** (halten nichts auf): `host_port_silent` (auf dem Port antwortet nichts), `host_port_unknown` (Gateway ließ sich nicht fragen), `host_dns` (DNS-Eintrag zeigt nicht hierher; dann wird kein Zertifikat angefordert),
`host_own_unknown`, `readable_name`. Öffentliche Namen stehen danach dauerhaft in Zertifikatslisten; das sagt der Hinweistext.

**Ports mit Verschlüsselung:** Zu 443, 8443, 8006, 9443 und 5001 spricht GateControl HTTPS, sonst HTTP. Der Plan nennt es.

**Nachprüfung** (`verify`):

1. Der Eintrag steht im Webserver, und **jeder** Weg dorthin verlangt eine Absenderadresse aus dem VPN. Steht er offen da: Schritt gescheitert, sofort zurückgenommen (`host_open`). Geprüft wird die geladene Konfiguration; einen echten Aufruf aus dem Internet kann der Server nicht machen.
2. Port über das Gateway, DNS, Zertifikat. Fehlt etwas davon, gilt der Schritt als erledigt, aber nicht bestätigt (`confirmed: false`).

**Rücknahme:** `hosts.remove`, nur mit den Nummern, die der Schritt selbst notiert hat (`applied: { host }`, geschrieben im selben Zug wie das Anlegen, also auch nach einem Absturz). Ohne diese Notiz oder bei anderem Inhalt: nichts wird gelöscht.

## Ergänzungen am Plan

Gelten für jeden Plan, alte Oberflächen kommen damit zurecht:

| Feld | Bedeutung |
|---|---|
| `confirm: { approve, undo }` | braucht diese Sitzung eine Bestätigung? `needsConfirm` bleibt und ist gleich `confirm.approve`. Bei `confirm: "always"` ist `approve` immer `true`, auch für den Rest eines Plans. `undo` wie bisher nur in einer anderen Anmeldung |
| `can.recheck` | es gibt einen erledigten, noch nicht bestätigten Schritt, der sich erneut prüfen lässt |
| `steps[].open` | Kennung der offenen Bestätigung, sonst `null`: `host_port`, `host_dns`, `host_dns_port`, `host_cert`, `host_stored`. Dazu passend steht in `result.help`, was hilft |
| `steps[].link` | `https://…` der angelegten Webadresse, sobald der Schritt bestätigt ist, sonst `null` |

`POST /assistant/plans/:id/recheck` („Erneut prüfen“): wiederholt nur die Nachprüfung der offenen Schritte und schreibt das Ergebnis an den Schritt. Ist eine Ausstellung wegen des DNS-Eintrags angehalten und stimmt er jetzt, wird das Zertifikat angefordert. 200 `{ plan }`.
409 `closed`, wenn nichts offen ist oder die Stelle inzwischen geändert wurde, 409 `stopped` beim Not-Aus, 409 `area_off`, wenn der Bereich oder der Assistent aus ist, 429 `too_soon` öfter als alle 10 Sekunden. Der Zustand des Plans ändert sich nicht.

Mitteilungen nennen wie bisher weder Namen noch Domain. Im Protokoll stehen die Schritte wie bei jeder Aktion; die KI bekommt Einträge des Assistenten nicht zu lesen.

## Was in Paket 1 allein anders ist als im Entwurf

- Das Konto für den Fernzugriff fragt die Karte noch nicht: Es hätte hier keine Wirkung. Das Feld kommt mit Paket 2, Vorgabe eigenes Konto ohne Administratorrechte.
- „Aus dem Internet, mit Anmeldung“ steht als „kommt später“ da, ohne Knopf (Paket 4).
- Die Plugin-Seite kann noch keinen Namen übernehmen. Die Karte zeigt ihn danach zum Kopieren; das Feld ist freiwillig.
- „Port ändern“ an einer schon angelegten Webadresse führt auf „Domains / Routen“, „Eintrag zeigen“ auf „Zertifikate“.

## Paket 2: Fernzugriff im selben Plan

Der Plan bekommt einen zweiten Schritt „In den Fernzugriff aufnehmen“. Den führt der Mensch am Server mit **einer Zeile** aus, der Plan **wartet** so lange. Nichts oben ändert seine Bedeutung.

### Grundsätze

- **Der Code entsteht erst auf „Befehl anzeigen“**, gilt 10 Minuten, einmal, für diesen Schritt. Befehl und Code stehen nur in der Antwort auf diese eine Anfrage: nie in Plan, Ereignis, Protokoll, Mitteilung, Verlauf oder bei der KI. Gespeichert wird nur die Kennung (`ce_…`), mit der sich nichts anmelden lässt.
- **Der Kern hält den Code in der Hand, nicht das Plugin.** Die Zeile kommt unverändert aus `gc.remote.enrollment.installer` (im Kern `agentScript.installer`). Sie wird nur durchgereicht, weder zerlegt noch ausgewertet; ihre Form darf sich ändern. Den Code erzeugt der Kern selbst und gibt dem Plugin nur die Kennung. Je Plan entsteht nur ein Code zur selben Zeit: Solange das Plugin antwortet, bekommt jede weitere Anfrage 429 `too_soon`. Wartet der Plan nicht mehr, wenn die Antwort kommt, wird der Code ungültig, ohne dass ihn jemand gesehen hat.
- **Weiter geht es nur, wenn der Server es selbst sieht.** Kein Knopf „Erledigt“. Vor dem Weitermachen gelten wieder alle Prüfungen eines Schritts.
- **Warten hält niemanden auf.** Es läuft weiter höchstens ein Plan, Warten zählt nicht als Laufen.

### Zustand `waiting_human`

| Von | Nach | Wann |
|---|---|---|
| `running` | `waiting_human` | der Schritt braucht den Menschen. `waitUntil` = jetzt + 24 Stunden |
| `waiting_human` | `running` | der Server hat gesehen, dass sich das Gerät angemeldet hat. Läuft gerade ein anderer Plan, versucht er es weiter |
| | `done`, Code `partly` | „Hier beenden“ (`POST /:id/finish`), wenn davor schon ein Schritt erledigt ist |
| | `canceled`, Code `halted` | „Hier beenden“, wenn noch nichts erledigt ist |
| | `canceled` | Frist um (`wait_over`), Not-Aus (`stopped`), Bereich oder Assistent aus, freigebende Person kein Administrator mehr (`approver`), Sicherung eingespielt (`restored`) |

- `waitUntil` ist eine eigene Spalte. `expiresAt` steckt in der Prüfsumme und bleibt, wie es ist; für einen freigegebenen Schritt zählt es nicht mehr.
- **Jedes Ende ohne Erfolg schließt den Zugang:** Ein nicht eingelöster Code wird ungültig (Schritt `skipped`). Ist er schon eingelöst, aber das Gerät noch nicht fertig angemeldet, wird der entstandene Zugang gesperrt (Schritt `rolled_back`). Ließ sich das nicht tun, steht der Plan auf `needs_attention`.
- **Neustart:** Der Plan wartet weiter, der Server sieht wieder nach.
- Fertige Schritte bleiben und lassen sich zurücknehmen. „Als neuen Plan vorlegen“ holt den Rest nach.
- „Freigaben“ zählt `open`, `running` und `waiting_human` als offen.

Schritt: neuer Zustand `human` („wartet auf dich“).

**`halted`** gilt für jeden Plan: Wird er angehalten, bevor ein Schritt erledigt ist, steht er auf `canceled` mit „Angehalten, es wurde nichts geändert.“, nicht auf `done`. Er lässt sich neu vorlegen.

### API

| Weg | Wirkung |
|---|---|
| `POST /plans/:id/human` `{ digest, confirmation? }` | „Befehl anzeigen“ und „Neuen Code erzeugen“. 200 `{ plan, command: { wget, curl, expiresAt } }`. Ein früherer Code dieses Schritts wird dabei ungültig. In einer anderen Anmeldung als der, die den Plan **freigegeben** hat, erst nach „Bist du es?“ (`POST /:id/confirm` mit `for: "human"`) |
| `POST /plans/:id/finish` | „Hier beenden“, ohne Bestätigung |

Fehler zusätzlich: 409 `redeemed` (der Code ist schon benutzt, ein neuer würde ein zweites Gerät anmelden), 409 `not_possible` mit `reason`, 429 `too_soon` (ein neuer Code höchstens alle 5 Sekunden). `finish` geht immer, solange der Plan wartet.

Im Plan:

```json
{ "state": "waiting_human", "waitUntil": "…", "confirm": { "approve": true, "undo": false, "human": false }, "can": { "human": true, "finish": true },
  "steps": [ { "state": "human", "du": true, "human": { "phase": "code", "expiresAt": "…", "hint": null,
    "live": [ { "key": "code", "state": "done", "text": "Code erzeugt" }, { "key": "redeemed", "state": "run", "text": "Wartet auf den Server …" }, { "key": "vpn", "state": "open", "text": "…" }, { "key": "registered", "state": "open", "text": "…" } ] } } ] }
```

- `steps[].page`: Seite des Plugins (`/plugins/<id>`), sobald der Schritt erledigt ist, sonst `null`.
- `du: true`: Bei diesem Schritt ist der Mensch gefragt, auch schon im offenen Plan.
- `human` nur im Zustand `human`. `phase`: `idle` (noch kein Code), `code` (Code wartet), `expired`, `redeemed` (benutzt), `vpn` (verbunden).
- `hint`: `null` oder `{ code, title, text }`. `no_handshake`: eingelöst, aber nach 2 Minuten kein VPN. `no_share`: verbunden, aber nach einer Minute keine Anmeldung. `conflict`: das Plugin braucht eine Entscheidung auf seiner Seite.
- Jede Änderung ist ein Ereignis `step`. Neu im Strom: `human` (wartet) und `resume` (geht weiter).

### Was der Server prüft

**Beim Anzeigen:** Not-Aus, Bereich, Assistent, die freigebende **und** die fragende Person sind Administratoren, Plugin und Version wie im Plan. Das Gerät gehört der freigebenden Person.

**Beim Nachsehen** (alle 3 Sekunden, nur solange ein Code unterwegs ist): eingelöst (genau dieser Code), erster Handshake danach, dann fragt er das Plugin, ob sich das Gerät mit genau diesem Zugangstoken angemeldet hat.

**Zum Schluss:** Das Gerät ist im VPN, das Konto ist das aus dem Plan, SSH antwortet an der VPN-Adresse. Der Bericht nennt Name und System des Geräts. Ein anderes Konto: Schritt gescheitert, Zugang gesperrt. SSH antwortet nicht: erledigt, nicht bestätigt (`remote_ssh`).

**Rücknahme:** Zugangstoken widerrufen, VPN-Gerät ausschalten, nichts löschen. Nur, solange beides noch so ist wie nach dem Schritt. Das Programm bleibt auf dem Server; der Bericht nennt den Befehl zum Entfernen.

### Karte

`server_web_remote` hat zusätzlich `account: "new" | "existing"` und `user`. `name` ist dann Pflicht. Vorgabe ist `new`: eigenes Konto `gcwartung` ohne Passwort und ohne Administratorrechte. `root` wird abgelehnt.

`open: "yes" | ""` ist die Wahl „Ohne Zustimmung am Server verbinden“, Vorgabe **nein**. Sie steht immer sichtbar im Plan, so oder so (Hinweis `remote_open` oder `remote_confirm`), steckt in der Prüfsumme und gilt damit als Wahl der Person, die freigibt.

**Besitzer** des Geräts ist die freigebende Person, und **nur sie** bekommt den Befehl (sonst 403 `not_yours`, `can.human: false`, `steps[].human.yours: false`). Jeder andere Administrator sieht den Stand und kann den Plan beenden.

`remote.state` hat zwei Werte mehr: `step` (der Fernzugriff ist Teil des Plans) und `area_off` (Bereich „Fernzugriff einrichten“ ist aus). Bei allem außer `step` entsteht nur die Webadresse, und die Karte sagt warum; `ready` heißt weiterhin: auf der Seite des Plugins von Hand.

Neuer Bereich `remote`, „Fernzugriff einrichten“, Vorgabe aus. Er erscheint in den Einstellungen nur, wenn ein Plugin die Aktion anbietet.

### Aktionen eines Plugins

Abschnitt im `plugin.json`, ältere Server übergehen ihn:

```json
"assistantActions": [ {
  "id": "linux_device", "mechanism": "enrollment", "risk": "medium",
  "params": { "name": { "maxLength": 60 }, "account": { "maxLength": 32 } },
  "texts": { "title": { "de": "{{name}} in den Fernzugriff aufnehmen", "en": "…" }, "before": {}, "after": {}, "note": {}, "undone": {}, "registered": {} },
  "errors": { "name_taken": { "de": "…", "en": "…" } }
} ]
```

- `params`: bei `enrollment` genau `name` und `account`. Dazu bekommt der Hook `open` (`true`/`false`).
- Höchstens 4 je Plugin. Texte sind Vorlagen aus dem Paket, `{{…}}` nur für Felder aus `params`; ihre Werte stehen im Plan abgehoben wie alle anderen. Sie werden beim Installieren geprüft und stecken im Plan und damit in der Prüfsumme.
- `mechanism` ist der Teil, den der Kern ausführt. Es gibt nur `enrollment`, und nur mit `permissions.remote`. Ein unbekannter Wert lehnt das Paket ab.
- Angeboten nur bei `signature: "trusted"`, wenn das Plugin läuft, lizenziert ist und `gc.remote` mindestens Version 12 hat.
- Der Kern bildet daraus einen Eintrag mit der Kennung `<plugin>.<id>`, `card: true`, `confirm: "always"`, „nie allein“ und „nie vorgeschlagen“ (`policy.barred` gilt für jede Aktion eines Plugins, ohne Liste). `risk: "high"` wird abgelehnt.
- Kennung und **Version** des Plugins stehen im verglichenen Stand: Nach einem Update vor der Freigabe oder vor dem ersten Code gilt der alte Plan nicht mehr (`changed`).

Hook `assistantAction({ action, call, params, user, lang, ticket? }, gc)`, 10 Sekunden, Antworten geprüft und gekürzt. Vom Gespräch erfährt das Plugin nichts.

| `call` | Antwort |
|---|---|
| `prepare` | `{ ok: true }` oder `{ ok: false, code }` (aus `errors`) |
| `begin` | bekommt `ticket`, die Kennung des Codes. Den **Code erzeugt der Kern**, das Plugin sieht ihn nie und handelt hier für niemanden. Es legt nur seinen Platzhalter an → `{ ok: true }`. Alles andere, auch keine Antwort in 10 s: der Code wird ungültig, `not_possible`/`remote_unavailable`. Eine Kennung in der Antwort zählt nicht |
| `state` | `{ state: "waiting" \| "registered" \| "conflict", device?: { name, account, os, tokenDeviceId, open } }` |
| `end` | der Zugang ist zu (`reason: "canceled" \| "undone"`, dazu `device: { tokenDeviceId }`, wenn ein Gerät entstanden ist). Nur zur Kenntnis; der Kern hat ihn schon geschlossen und wartet nicht auf die Antwort |

`open` in `state` sagt, ob das Gerät ohne Zustimmung verbinden lässt. Sagt der Plan „mit Zustimmung“ und das Gerät nach einer Minute noch etwas anderes, endet der Schritt mit `remote_mode`, und der Zugang wird gesperrt. Im umgekehrten Fall wird der Schritt fertig, und das Ergebnis nennt den Unterschied (`remote_asks`). Fehlt `open`, geht der Plan nicht weiter.

**Zurücknehmen und „Erneut prüfen“** hängen nicht an der Zeile des Codes, die nach einem Tag gelöscht wird: Token und VPN-Gerät stehen am Schritt, sobald der Code eingelöst ist.

### Mitteilungen

`assistant_plan_human` (normal, Thema „System“): einmal, wenn der Plan nach 4 Stunden noch auf den Schritt am Server wartet. Fertig meldet `assistant_plan_done` wie bisher. Kein Name, keine Domain, kein Befehl.
