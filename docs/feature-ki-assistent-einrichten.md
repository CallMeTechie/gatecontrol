# KI-Assistent: neue Server einrichten – Vertrag

Status: **Paket 1** (Karte und Aktion „Webadresse anlegen, nur im VPN“), nach dem Update aus. Baut auf `docs/feature-ki-assistent.md` (Gespräch)
und `docs/feature-ki-assistent-plaene.md` (Pläne) auf; alles dort gilt weiter. **Paket 2** (Plan, der wartet, und Fernzugriff im selben Plan) und **Paket 4** (aus dem Internet, mit Anmeldung) stehen in eigenen Teilen am Ende.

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
  "access": [ { "id": "vpn" } ], "later": [], "loginOff": { "code": "area_off", "text": "…" }, "existing": null,
  "remote": { "state": "ready", "text": "…", "href": "/plugins/gatecontrol-remote" },
  "blocked": null,
  "can": { "submit": true, "cancel": true }
}
```

- `place`: Domain und Gateway, zu denen die eingetragene Webadresse gehört; `null`, solange das nicht feststeht. Nur Anzeige: Das Gateway gehört zur Domain.
- `access` nennt, was jetzt wählbar ist, `loginOff`, warum `login` fehlt (Paket 4). `later` ist leer.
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
- Der Name des Portals im VPN (`home.<interner Name>`) wird dafür nicht gefragt: Öffentliche DNS-Server kennen ihn nie, und er führt zur VPN-Adresse von GateControl.
- Kann GateControl seine eigene Adresse im Heimnetz nicht feststellen (eigenes Container-Netz, oder die Namensauflösung antwortet nicht in 3 Sekunden), steht das als Hinweis `host_own_unknown` im Plan.
- Direkt vor dem Schreiben, ohne Warten dazwischen, noch einmal alles (`beforeWrite`, `env.still()`): Plan läuft noch, Not-Aus, Bereich, Assistent, Rolle, „Anhalten“, Domain und ihr Gateway wie im Plan, Name frei, Lizenz. Bei einer Abweichung wird nichts geschrieben.

**Aufrufgrenzen:** `/assistant` hat eigene, je Anmeldung. „Alles stoppen“, Anhalten, „Hier beenden“, Ablehnen und Rückgängig machen haben noch eine eigene (240 je Minute): Offene Dashboards derselben Adresse können sie nicht aufbrauchen.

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
| `steps[].open` | Kennung der offenen Bestätigung, sonst `null`: `host_port`, `host_gateway` (das Gateway ließ sich nicht fragen, über den Server sagt das nichts), `host_dns`, `host_dns_port`, `host_cert`, `host_stored`; bei Paket 4 `publish_port`, `publish_gateway`. Dazu passend steht in `result.help`, was hilft |
| `steps[].link` | `https://…` der angelegten Webadresse, sobald der Schritt bestätigt ist, sonst `null` |

`POST /assistant/plans/:id/recheck` („Erneut prüfen“): wiederholt nur die Nachprüfung der offenen Schritte und schreibt das Ergebnis an den Schritt. Ist eine Ausstellung wegen des DNS-Eintrags angehalten und stimmt er jetzt, wird das Zertifikat angefordert. 200 `{ plan }`.
409 `closed`, wenn nichts offen ist oder die Stelle inzwischen geändert wurde, 409 `stopped` beim Not-Aus, 409 `area_off`, wenn der Bereich oder der Assistent aus ist, 429 `too_soon` öfter als alle 10 Sekunden. Der Zustand des Plans ändert sich nicht.

Mitteilungen nennen wie bisher weder Namen noch Domain. Im Protokoll stehen die Schritte wie bei jeder Aktion; die KI bekommt Einträge des Assistenten nicht zu lesen.

## Was in Paket 1 allein anders ist als im Entwurf

- Das Konto für den Fernzugriff fragt die Karte noch nicht: Es hätte hier keine Wirkung. Das Feld kommt mit Paket 2, Vorgabe eigenes Konto ohne Administratorrechte.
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

## Paket 4: aus dem Internet, mit Anmeldung

Code: `plans/actions/publish.js` (Ablauf), `plans/actions/loginGate.js` (greift die Anmeldung?). Tests: `tests/assistant_setup_publish.test.js`, Browser `tests/e2e/scenarios/49-assistant-publish.js`. Zwei Aktionen: eine neue Webadresse gleich mit Anmeldung ins Internet stellen (zweite Auswahl der Karte) und
eine vorhandene, die nur im VPN erreichbar ist, mit Anmeldung öffnen. Alles aus Paket 1 und 2 gilt weiter.

### Feste Regeln

- **Nie offen ohne Anmeldung.** Keine Aktion, kein Feld und kein Fehlerweg führt dorthin. Offen heißt hier: `external_enabled = 1`.
- **Erst zu, dann Anmeldung, dann prüfen, dann auf.** Geöffnet wird ganz zum Schluss, und nur, wenn die Anmeldung beim Aufruf nachweislich greift. Lässt sich das nicht prüfen, bleibt die Adresse zu, und der Schritt ist gescheitert.
- **Eigene Freigabe, immer mit „Bist du es?“** (`confirm: "always"`). Der Dialog nennt die Adresse und sagt, dass sie danach aus dem Internet erreichbar ist.
- **Zurück heißt zuerst zu.** Beim Zurücknehmen und bei jedem Fehler wird als Erstes wieder auf „nur im VPN“ gestellt, erst danach die Anmeldung oder der Eintrag entfernt.
- **Nie allein, nie von selbst vorgeschlagen, nie über `propose_plan`** (`card: true`, `policy.NEVER_ALONE`). Die KI öffnet nur die Karte.
- Risiko **mittel**.

### Bereich

Eigener Bereich `publish`, „Webadressen ins Internet öffnen“, Vorgabe **aus**. Wer „Webadressen anlegen“ eingeschaltet hat, hat „zuerst nur im VPN“ zugestimmt; ein Update darf das nicht erweitern.
`host_create_login` braucht **beide** Bereiche (`hosts` und `publish`), `host_publish` nur `publish`. Ausschalten hält einen laufenden Schritt vor dem Öffnen auf.

### Karte

`access` nennt `login`, wenn alles dafür da ist. Sonst steht der Grund in `loginOff: { code, text }`, ohne Auswahl:

| `code` | Bedeutung |
|---|---|
| `area_off` | Bereich `publish` ist aus |
| `mail` | es ist kein Mailversand eingerichtet (`isSmtpConfigured`) |
| `license` | Anmeldung vor Webadressen (`route_auth`) ist nicht lizenziert |

`later` entfällt (leer).

Neue Felder in `values`: `access: "vpn" | "login"`, `email` (Pflicht bei `login`, eine Adresse). Vorgabe bleibt immer `vpn`, auch wenn die Bitte „aus dem Internet“ sagt; dann weist die Karte auf die zweite Auswahl hin.
Die E-Mail-Adresse wird **nicht** aus dem Gespräch übernommen und nie an die KI gegeben. Leer lassen und selbst eintragen.

Neue Vorlage `web_publish` für `ask_setup`: „eine vorhandene Webadresse aus dem Internet erreichbar machen“, nur Feld `domain`. Die Karte hat dann nur Webadresse und E-Mail.
`POST /ports` gibt es dort nicht. Angeboten wird die Vorlage nur, wenn `publish` auf „Fragen“ steht, die beiden anderen nur mit `hosts`.

### Aktion `host_create_login`

Ein einziger Schritt, denn `propose` prüft jeden Schritt schon beim Vorlegen, und einen für eine noch nicht vorhandene Adresse gibt es nicht. Parameter `{ zone, sub, lan, port, email }`.

Vorprüfung wie `host_create`, dazu:

| Prüfung | sonst |
|---|---|
| Mailversand, Lizenz `route_auth` | `publish_mail`, `license` |
| öffentlicher Name, DNS-Eintrag zeigt hierher | `publish_dns` (nicht nur ein Hinweis wie bei „nur im VPN“: ohne ihn gibt es kein Zertifikat und von außen keinen Weg) |
| E-Mail-Adresse gültig, höchstens 254 Zeichen, ohne Steuer- und Richtungszeichen | `field` |

Ablauf, jeder Punkt erst nach dem vorigen:

1. `hosts.create(…, external_enabled: false)`, notiert wie in Paket 1.
2. Anmeldung setzen: `email_code` an genau diese Adresse, Sitzung 24 Stunden, `app_login` aus, keine Freigabe-Links. Abgleich mit dem Webserver; anders als im Portal ist ein gescheiterter Abgleich hier ein Fehler.
3. Zertifikat abwarten (höchstens 2 Minuten; Not-Aus und „Anhalten“ beenden das Warten). Ohne Zertifikat lässt sich der nächste Punkt nicht prüfen.
4. **Prüfen, dass die Anmeldung greift** (siehe unten), solange die Adresse noch zu ist.
5. Direkt vor dem Öffnen, ohne Warten dazwischen, noch einmal: Not-Aus, beide Bereiche, Assistent, Rolle, „Anhalten“, Eintrag und Anmeldung genau wie von diesem Schritt gesetzt.
6. Öffnen (`routes.bulkUpdate`, `external_enabled: true`). Kommt darauf ein Fehler, kann der Webserver trotzdem geladen haben: Dann wird sofort geschlossen (siehe „Geschlossen heißt gesehen“).
7. Noch einmal prüfen, jetzt offen. Das gehört noch zum Schritt selbst. Greift die Anmeldung nicht: sofort schließen, Schritt gescheitert (`publish_open`).

Scheitert etwas, wird alles zurückgenommen. Nach einem Absturz an irgendeiner Stelle ist die Adresse entweder noch zu oder hat ihre geprüfte Anmeldung; der Plan steht dann wie bisher auf „unterbrochen“ und lässt sich zurücknehmen.

### Geschlossen heißt gesehen

Hat ein Schritt zu öffnen versucht, gilt die Adresse erst dann als geschlossen, wenn der Webserver neu geladen hat **und** seine geladene Konfiguration gelesen wurde und auf jedem Weg eine Absenderadresse aus dem VPN verlangt. Ein Abgleich, der ohne Fehler nichts getan hat (`syncToCaddy` → `false`), zählt nicht.
Sonst: `publish_not_closed`, der Schritt steht auf `attention`, der Plan auf `needs_attention`, und **die Anmeldung bleibt**. Entfernt werden Anmeldung oder Eintrag nur nach einem gesehenen Schließen. Gespeichert wird in jedem Fall `external_enabled = 0`, damit kein späteres Neuladen wieder öffnet.

**Es wird nachgeholt** (`plans/closing.js`): GateControl gleicht nach 3 Sekunden erneut ab und sieht nach, danach in wachsenden Abständen bis 60 Sekunden, bis der Webserver es bestätigt. Das geht nach einem Neustart weiter und auch bei Not-Aus oder ausgeschaltetem Bereich; Schließen braucht keine Erlaubnis.

- Bis dahin steht am Eintrag unter „Domains / Routen“ „Noch nicht sicher geschlossen“ (`entries[].closing`), und für diese Adresse gibt es keinen neuen Plan.
- Danach wird der Rest zurückgenommen, wie es der Schritt vorhatte. Der Schritt steht auf `undone` bzw. `rolled_back`, der Plan auf `done`/`undone` bzw. `failed`, und eine Mitteilung sagt es (`assistant_plan_closed`, ohne Namen).
- Hat inzwischen jemand etwas anderes an der Adresse geändert, wird nur geschlossen, der Rest bleibt stehen. Hat jemand sie von Hand wieder geöffnet, hört GateControl auf.
- Nach dem Einspielen einer Sicherung nicht mehr: Die Nummern meinen andere Routen. Den Abgleich mit der eingespielten Sicherung holt GateControl allgemein nach, wenn der Webserver gerade stumm ist (`caddySync.syncUntilDone`, auch nach einem Neustart). Gehört der Webserver einer anderen Instanz, wird nicht nachgeholt.
- Gesperrt ist die Route dabei erst, wenn der Webserver geantwortet hat und der Rest zurückgenommen wird, nicht bei jedem Versuch.

**Einträge von Hand bleiben.** Eine Rücknahme löscht einen Host nur, wenn darin nichts als der Eintrag dieses Schritts steht. Sonst wird die Adresse geschlossen, Host und Anmeldung bleiben, und der Schritt steht auf `attention` mit `publish_others`.

**Angehalten beim Warten** (Not-Aus, „Anhalten“, Bereich aus): Der Schritt steht auf `rolled_back` mit Code `halted` („Angehalten … und zurückgenommen“), der Plan auf `canceled` mit dem Grund (`stopped`, `area_off`, …), bei „Anhalten“ mit `halted_back`.

**Keine Antwort ist kein Nein.** Ein Neuladen des Webservers kappt laufende Verbindungen, egal wer es ausgelöst hat. Bleibt ein Aufruf der Prüfung ohne Antwort, wird er bis zu 3 Sekunden lang wiederholt, danach zählt er als nicht bestanden. Jede andere Antwort zählt sofort.

### Niemand sonst zur selben Zeit

Solange ein Schritt an einer Route arbeitet (Anmeldung setzen bis zur zweiten Prüfung, Schließen, „Erneut prüfen“), lehnt GateControl Änderungen von Hand an dieser Route, ihrem Host, ihrer Domain, ihrer Anmeldung und ihren Freigabe-Links ab: 409 `route_busy` (`services/routeHold.js`). Die Sperre sitzt in den Diensten, gilt also auf jedem Weg dorthin. Zurücknehmen und „Erneut prüfen“ antworten in dieser Zeit ebenso, bevor sich am Plan etwas ändert. Eine Nummer in `/routes/:id` besteht nur aus Ziffern, alles andere, das eine Zahl wäre (`7.0`, `0x7`), ist 400. Lesen geht weiter. Nur im Speicher; nach einem Neustart arbeitet kein Schritt mehr.

### Aktion `host_publish`

Eine vorhandene Webadresse öffnen. Parameter `{ route, email }`. Vorher und Nachher nennen bisherigen und neuen Zugriff.

Geht nur, wenn (sonst `reason`):

| Bedingung | `reason` |
|---|---|
| eine Webadresse, kein Port-Eintrag (`route_type` nicht `l4`); L4 kennt keine Anmeldung | `publish_kind` |
| eingeschaltet und noch nur im VPN | `already`, `publish_off` |
| nicht GateControl selbst, sein Portal oder die Adresse, über die gerade gearbeitet wird, und nicht von CON10ER verwaltet | `publish_own`, `route_managed` |
| keine Personen- oder Geräteliste (`acl_enabled`): Sie ließe von außen ohnehin niemanden durch | `publish_acl` |
| keine eigene Passwortabfrage (Basic Auth): Die Anmeldung von GateControl wirkt daneben nicht | `publish_basic` |
| keine Anmeldung nur über Freigabe-Links (`share`) | `publish_share` |
| verschlüsselt (HTTPS an) | `publish_plain` |
| genau eine Webadresse dieses Namens | `route_two`, `publish_none` |
| öffentlicher Name, DNS, Mailversand, Lizenz | wie oben |

- **Hat sie schon eine Anmeldung** (Code per E-Mail, E-Mail mit Passwort, Authenticator), bleibt genau diese. Das Feld E-Mail entfällt, der Plan nennt die Art. Geändert wird dann nur `external_enabled`.
- **Hinweise im Plan:** Die Anmeldung gilt danach auch im VPN (`publish_vpn_too`), Apps ohne Browser kommen nicht mehr hinein (`publish_apps`), noch gültige Freigabe-Links gelten dann auch von außen (`publish_links`, mit Anzahl), ebenso schon bestehende Anmeldungen, wenn die Anmeldung bleibt (`publish_sessions`, mit Anzahl und längster Dauer), weitere Einträge derselben Adresse bleiben, wie sie sind (`publish_other`).
- Ablauf: Punkte 2 bis 7 von oben. Verglichen vor dem Schritt und vor der Rücknahme: die ganze Route mit Anmeldung, Listen und Filtern als Prüfsumme (`guards()` aus `actions/routes.js`).
- **Rücknahme:** schließen, prüfen, dass jeder Weg wieder eine Absenderadresse aus dem VPN verlangt, dann die Anmeldung entfernen, falls dieser Schritt sie gesetzt hat. Sitzungen und Codes der Anmeldung verfallen dabei. Schon offene Verbindungen (WebSocket) laufen weiter, bis der Webserver sie beendet (`GC_CADDY_STREAM_CLOSE_DELAY`, Vorgabe 1 Stunde); Plan und Bericht sagen das.
- **Seitdem geändert:** 409 `undo_changed` wie bei jedem Plan, auch bei geändertem `app_login` oder geänderter Sitzungsdauer. Steht die Adresse dabei gerade ohne Anmeldung offen, sagt die Meldung genau das und nennt den Weg zum Schließen.

### Wann die Anmeldung „greift“

Beides muss stimmen, beim ersten Mal vor dem Öffnen und noch einmal danach:

**1. In der geladenen Konfiguration, auf jedem Weg zur Route** (`caddyApi('/config/')`). Zur Adresse und zu jedem ihrer Aliasnamen werden alle Einträge aller Server gesucht. Auf jedem Weg, der beim Ziel ankommt, steht **vor** dem Ziel die Rückfrage an `/route-auth/verify` mit genau diesem Namen, und ihre Antwort lässt nur bei 2xx weiter. Ohne Anmeldung erreichbar ist einzig `/route-auth/*`, und das führt nur zu GateControl. Unbekannte Bausteine vor der Rückfrage zählen als „greift nicht“; erlaubt sind nur Protokoll und Bot-Schutz. Bei Aliasnamen, die nur weiterleiten, genügt die Weiterleitung auf den Hauptnamen.

**2. Durch einen echten Aufruf.** GateControl ruft die Adresse auf dem eigenen Webserver auf, ohne Sitzung, mit richtigem Namen und geprüftem Zertifikat, und folgt keiner Weiterleitung:

| Aufruf über | solange zu | wenn offen |
|---|---|---|
| die eigene VPN-Adresse (zählt als „im VPN“) | zur Anmeldung geschickt | zur Anmeldung geschickt |
| `127.0.0.1` (zählt wie „von außen“) | abgewiesen | zur Anmeldung geschickt |

„Zur Anmeldung geschickt“ ist genau 302 nach `/route-auth/login?route=<Name>`. Geprüft wird je Name (Hauptname, mitbediente Aliasnamen) die Startseite, ein tiefer Pfad und eine andere Methode (`POST`). Jede andere Antwort, auch keine, ist ein Nein. Vom Inhalt der Antwort wird nichts gespeichert.

**Zusätzlich** steht in der Datenbank genau die Anmeldung, die der Plan nennt, und die Route ist die einzige eingeschaltete mit diesem Namen: `/route-auth/verify` sucht sie über den Namen.

Einen Aufruf wirklich von außen kann der Server nicht machen; das sagt der Bericht. „Bestätigt“ heißt: Zertifikat gültig, Port antwortet, ohne Anmeldung kommt niemand hinein. Ob der Code im Postfach ankommt, prüft er nicht und rät zu einem Versuch.

### Was wo steht

- Die E-Mail-Adresse steht im Plan (jeder Administrator sieht ihn) und in der Anmeldung selbst. Im Protokoll steht sie gekürzt wie bei `maskEmail`, in Mitteilungen und bei der KI gar nicht.
- `steps[].link` wie bisher nach der Bestätigung. `steps[].publishes`: die Adresse, die der Schritt öffnet, sonst `null`; „Bist du es?“ nennt sie.
- `existing` der Karte: `null` oder `{ keeps }`, ob die schon vorhandene Anmeldung bleibt. Bei einem falschen Zugriff steht `access`, bei der E-Mail-Adresse `email` als `field`.
- „Erneut prüfen“ öffnet nie etwas. Es wiederholt nur die Prüfung einer offenen Adresse; greift die Anmeldung dabei nicht mehr, wird geschlossen und der Plan steht auf `needs_attention`.
- „Als neuen Plan vorlegen“ prüft alles neu.

### Tests, die es geben muss

1. Beide Aktionen von der Karte bis zur Rücknahme.
2. Zu jedem Punkt des Ablaufs: Fehler, Not-Aus, Bereich aus und Absturz genau dort. Danach ist `external_enabled = 0` oder die Anmeldung greift.
3. Erfundene Webserver-Konfigurationen, die nicht durchgehen dürfen: zweiter Weg ohne Rückfrage, Rückfrage hinter dem Ziel, anderer Name in der Rückfrage, Aliasname ohne sie, Antwort ohne Umleitung, L4-Eintrag auf demselben Namen, eine zweite Route mit demselben Namen.
4. Jemand entfernt oder ändert die Anmeldung zwischen Prüfung und Öffnen.
5. Untergeschobene Werte: E-Mail und Domain von der KI statt vom Menschen, Zeilenumbrüche in der Adresse, `login` in der Karte bei ausgeschaltetem Bereich.
6. Der Server antwortet weiter (keine Pause über 100 ms).

## Paket 6a: Handy für eine vorhandene Person

Code: `plans/actions/phones.js` (Aktion), dieselbe Karte (`setup/index.js`, Vorlage `phone`). Tests: `tests/assistant_setup_phone.test.js`, Browser `tests/e2e/scenarios/50-assistant-phone.js`.

Ein Administrator bittet im Gespräch, das Handy einer Person einzurichten. Karte, Plan, „Bist du es?“, Code, Warten und Prüfen laufen wie in Paket 2. Nur Handys: Ein PC bekäme eine eigene Zeile in `KINDS` und einen **eigenen Bereich**, damit ein Update die Zustimmung zu „Handys“ nicht erweitert.

### Was es schon gab und benutzt wird

| Baustein | Verwendung |
|---|---|
| „Benutzer › Gerät hinzufügen“, `clientEnrollment.createCode` | derselbe Code: 10 Minuten, einmal, Rechte der App, an das einlösende Handy gebunden, wenn die Gerätebindung an ist |
| `remote/enrollment.js` (Paket 2) | Kennung, Stand, Schließen. Aussteller ist `#assistant`; so kann kein Plugin heißen, also liest keines diese Kennungen |
| Android-App | versteht `gatecontrol://enroll?…` als QR-Code **und** als angetippten Link, dazu das Eintippen des Codes. Sie fragt vor dem Einrichten nach |
| Peers: QR-Code und Datei der WireGuard-Konfiguration | für iPhones. Eine App von GateControl gibt es dort nicht |

### Feste Regeln

- **Nur vorhandene, eingeschaltete Personen.** Der Haushalts-Zugang zählt nicht. Kein Weg legt jemanden an oder ändert Konto, Rolle, Gruppen, Freigaben oder Profile.
- **Eigener Bereich** `phones`, „Handys einrichten“, Vorgabe **aus**. Immer „Bist du es?“ (`confirm: "always"`), nie allein (`policy.NEVER_ALONE`), nie von selbst vorgeschlagen, nie über `propose_plan` (`card: true`). Risiko mittel.
- **Der Plan sagt**, für wen das Handy ist, wie es heißt, welche Art es ist, was es danach darf und wie viele Geräte die Person schon hat.
- **Höchstens ein gültiger Code je Plan**, nach dem Ende keiner. Ein neuer Code macht den alten ungültig.
- **Vorher geprüft** (beim Vorlegen, vor dem Schritt, vor jedem Code und noch einmal, bevor er herausgeht): Person, Lizenz `vpn_peers`, https-Adresse für die App, Kinderschutz. Beim Einlösen prüft `clientEnrollment` Person und Lizenz wieder.
- **Rückgängig sperrt nur dieses Handy:** Zugangstoken widerrufen, VPN-Gerät ausschalten. Nichts wird gelöscht, andere Geräte der Person bleiben. Verglichen werden nur Nummer, Schlüssel und Besitzer des VPN-Geräts und sein Token; ein neuer Name oder eine neue Adresse hindert nicht. Ist das VPN-Gerät schon von Hand aus, wird bei Android trotzdem der Zugang der App widerrufen. Lehnt Rückgängig doch ab, nennt die Meldung den Weg von Hand (`byHand`), bei der App beide Stellen: „Benutzer“ und „Peers / Clients“.

### Das Handy gehört oft einer anderen Person

| Frage | Regel |
|---|---|
| **Wer sieht den Code?** | Nur die Person, die den Plan **freigegeben** hat, in der einen Antwort auf „Code anzeigen“. Andere Administratoren sehen nur den Stand (403 `not_yours`), die Person selbst sieht im Portal nichts davon. In einer anderen Anmeldung kommt davor wieder „Bist du es?“ |
| **Wie kommt er zur Person?** | Am sichersten liegt ihr Handy daneben und scannt. Sonst „Link kopieren“ und direkt an sie schicken, nie in eine Gruppe. Das sagen Plan (`phone_hand`), „Bist du es?“ und die Anzeige des Codes |
| **Und wenn ihn jemand anderes benutzt?** | Der Zugang gehört dann trotzdem der gewählten Person, mit deren Rechten, nie mehr. Es kann nur **ein** Gerät hinein. Der Bericht nennt den Namen, unter dem es im VPN steht, und rät zum Rückgängigmachen, wenn man es nicht kennt. Mehr kann GateControl nicht wissen: Wer das Handy in der Hand hält, sieht es nicht |
| **Wem gehört das Gerät?** | Der gewählten Person (`peers.user_id`, `api_tokens.user_id`), nie der freigebenden |
| **Wer steht im Protokoll?** | Als handelnd die freigebende Person (`assistant_plan_approved`, `assistant_plan_code`, `assistant_plan_step`; am Code `issuedBy`), als Besitzer die gewählte (`userId`). Weder Code noch Link, Schlüssel oder QR-Code |

### Welcher Weg steht zuerst?

Ist die App schon eingerichtet, **ersetzt** der geöffnete Link nach einer Nachfrage der App die vorhandene Einrichtung. Wer GateControl am eigenen Handy verwaltet, dürfte den Code einer anderen Person also nie nebenbei öffnen. `command.owner: { self, name }` sagt, ob das Handy der Person gehört, die den Code gerade sieht.

| | Eigenes Handy (`self`) | Handy einer anderen Person |
|---|---|---|
| Zuerst | mit Touchscreen „Auf diesem Handy öffnen“, sonst der QR-Code | immer der QR-Code, das andere Handy scannt ihn |
| Danach | „Link kopieren“, Code zum Eintippen, QR-Code | „Link kopieren“ zum Schicken, Code zum Eintippen |
| Android: „Auf diesem Handy öffnen“ | mit dem Hinweis, dass es eine vorhandene Einrichtung ersetzt | ganz unten, unauffällig. Erst eine Rückfrage: „Dieses Handy gehört danach zu …. Ist es schon mit GateControl eingerichtet, wird das ersetzt.“ Der Link steht nicht in der Seite |
| iPhone: „Datei für WireGuard laden“ | wie „Öffnen“, mit Hinweis | ganz unten, nur für das iPhone der Person |

Die Datei für WireGuard ersetzt nichts, sie legt einen weiteren Tunnel an. Sie entsteht im Browser aus derselben Antwort, der Server legt keine ab. Auf dem Gerät bleibt sie liegen; die Anzeige sagt, dass man sie danach löscht.

### iPhone: der QR-Code ist der Schlüssel

Die Konfiguration für WireGuard läuft nicht von selbst ab und lässt sich mehrfach einlesen. Deshalb:

- Das VPN-Gerät entsteht erst mit „Code anzeigen“. Meldet es sich nicht in 10 Minuten, oder kommt ein neuer Code oder das Ende des Plans, wird es **entfernt**, und der QR-Code ist wertlos. Dazu trägt es bis zum ersten Handshake eine eigene Ablaufzeit (`peers.expires_at`). Sie gilt auch ohne den Plan: nach einem Absturz direkt beim Anlegen oder wenn das unbenutzte Gerät aus einer Sicherung zurückkommt (spätestens eine Minute danach ausgeschaltet). Meldet es sich in den letzten Sekunden und ist schon aus, bevor der Plan es sieht, zählt der Code als abgelaufen: Ein neuer geht, das alte Gerät wird entfernt.
- Nach dem ersten Handshake bleibt der QR-Code so lange brauchbar, wie das Gerät eingeschaltet ist. Das steht im Plan (`phone_key`).
- Der private Schlüssel liegt wie bei jedem VPN-Gerät verschlüsselt in `peers`, nicht am Plan. Am Schritt steht nur die Prüfsumme des öffentlichen, damit nach einer eingespielten Sicherung nie ein fremdes Gerät mit derselben Nummer getroffen wird.
- Rechte: immer nur das VPN.

### Kinder

Kind ist, wer in einer nicht archivierten Familiengruppe die Rolle `child` hat (`householdSignin.isChild`).

- **Umgehen geht nicht.** Im VPN fragt ein Handy nicht den DNS-Filter zu Hause. Gelten dort für das Kind Zeiten oder Sperren oder gerade „Internet pausiert“, muss der DNS-Schutz im VPN **alles davon ebenfalls einhalten**. Sonst wird kein Plan vorgelegt und kein Code erzeugt. Die Meldung nennt das Profil zu Hause, das nicht gilt, den Grund und den nächsten Schritt:

  | Grund | Wann |
  |---|---|
  | `phone_child_off` | DNS-Schutz im VPN aus oder gerade ausgefallen, oder die VPN-Geräte fragen (auch) einen anderen DNS-Server („DNS-Server für Peers“ in den Einstellungen, sonst `GC_WG_DNS`) |
  | `phone_child_paused` | DNS-Schutz unterbrochen, für alle oder für diese Person, egal wie lange |
  | `phone_child_rules` | das Profil im VPN hält nicht alles ein, oder „Internet pausieren“ gilt im VPN nicht |

- **Verglichen wird der Inhalt, nicht der Name:** alle Listen, sichere Suche, gesperrte Seiten, jede Zeit (Tage, Anfang, Ende, was gesperrt ist) und **keine Ausnahme mehr**, auch keine, die im VPN für alle gilt. Ein Profil, das mit genau diesem Zuhause verbunden ist, trägt denselben Inhalt; eines, das mit einem anderen Zuhause verbunden ist, zählt mit dessen Inhalt. Jede Zeit muss in **einer** Zeit des VPN-Profils ganz enthalten sein. Was sich nicht sicher sagen lässt, zählt als Nein.
- **Was zu Hause zählt:** das Profil, das die Person nennt, sonst das für alle; dazu die Profile ihrer eigenen Geräte. An jedem Gateway mit DNS-Filter. Werbung und Schadseiten allein (Vorgabe für alle) sind keine Regel für ein Kind.
- **Der Plan verspricht nur, was gilt:** `phone_child_dns` nennt das Profil und sagt, dass es nur bei eingeschaltetem VPN gilt. `phone_child_foreign` kommt dazu, solange „Fremden DNS und DoT sperren“ aus ist. `phone_child_free`: Für die Person ist nichts eingestellt.
- Geprüft wird beim Vorlegen, vor jedem Code, bevor er herausgeht, und beim Abschluss. Ein kurzer Ausfall des Filters sperrt beim Abschluss nicht, eine geänderte Regel oder eine Unterbrechung schon.
- **Danach nicht mehr:** Regeln, die erst nach dem Einrichten gesetzt werden, prüft hier niemand, ebenso wenig wie bei „Gerät hinzufügen“.
- Der Assistent ändert keine Profile.
- Vorauswahl der Rechte ist „Nur VPN“. „Alles für die App“ bleibt wählbar, wie in „Gerät hinzufügen“, und steht dann im Plan.
- Wofür ein Kind oder seine Eltern extra zustimmen (Standort, Anmeldung am Fernseher), bleibt, wie es ist.
- Ob die freigebende Person Mutter oder Vater ist, prüft GateControl nicht: Jeder Administrator kann das wie bisher.

### Werkzeug und Karte

`ask_setup` hat die Vorlage `phone` und dafür das Feld `person` (Platzhalter `[Person-n]`). Übernommen wird es nur, wenn der Mensch den Namen in diesem Gespräch getippt hat und genau ein passendes Konto dahintersteht. Die Liste der Personen, der Name des Handys und alles andere auf der Karte gehen nie an die KI.

`values`: `{ person, name?, kind: "android" | "iphone", rights?: "app" | "vpn" }`. Die Karte bekommt dazu `people: [{ id, name, child }]`, bei anderen Vorlagen `null`. Ohne Namen heißt es „Handy von …“. `reason` bei `not_ready`: `phone_person`, `phone_limit`, `phone_https`, `phone_child_off`, `phone_child_paused`, `phone_child_rules`.

### Aktion `phone_add`

`POST /plans/:id/human` antwortet mit `command: { kind: "app", code, link, qr, expiresAt, owner }` oder `{ kind: "wireguard", qr, file: { name, text }, expiresAt, owner }`. `steps[].human.ask` sagt, worum es geht: `server` (Paket 2), `android` oder `iphone`. `live`: `code`, `redeemed` (nur Android), `vpn`. `hint`: `phone_quiet`, wenn der Code nach 2 Minuten benutzt, aber kein VPN da ist.

**Fertig ist es**, wenn der Server selbst sieht: genau dieser Code ist benutzt, das Gerät und sein Token gehören der gewählten Person, es nennt sich `android`, und es gab danach einen Handshake. Hat ein anderes Gerät den Code benutzt (`phone_kind`) oder gehört es jemand anderem (`phone_owner`), wird der Zugang sofort gesperrt, ein falsches Gerät schon vor dem Handshake. Ebenso, wenn die Person inzwischen ausgeschaltet ist oder der Kinderschutz im VPN nicht mehr gilt. Die Art des Geräts meldet die App selbst.
