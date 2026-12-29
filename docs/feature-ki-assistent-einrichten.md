# KI-Assistent: neue Server einrichten – Vertrag

Status: **Paket 1** (Karte und Aktion „Webadresse anlegen, nur im VPN“), nach dem Update aus. Baut auf `docs/feature-ki-assistent.md` (Gespräch)
und `docs/feature-ki-assistent-plaene.md` (Pläne) auf; alles dort gilt weiter. Abschnitt „Schnittstelle für Paket 2“ ist nur eine Skizze.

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

## Was in Paket 1 anders ist als im Entwurf

- Das Konto für den Fernzugriff fragt die Karte noch nicht: Es hätte hier keine Wirkung. Das Feld kommt mit Paket 2, Vorgabe eigenes Konto ohne Administratorrechte.
- „Aus dem Internet, mit Anmeldung“ steht als „kommt später“ da, ohne Knopf (Paket 4).
- Die Plugin-Seite kann noch keinen Namen übernehmen. Die Karte zeigt ihn danach zum Kopieren; das Feld ist freiwillig.
- „Port ändern“ an einer schon angelegten Webadresse führt auf „Domains / Routen“, „Eintrag zeigen“ auf „Zertifikate“.

## Schnittstelle für Paket 2 (Skizze, nicht gebaut)

Paket 2 ergänzt; nichts oben ändert seine Bedeutung.

**Karte.** `server_web_remote` bekommt die Felder `account: "new" | "existing"` und `user`, der Plan daraus den zweiten Schritt `remote.linux_device`. `values` und `setup.values` dürfen weitere Schlüssel haben. Der Name aus `values.name` wird dessen Parameter.

**Zustand `waiting_human`.** Eigener Zustand eines Plans neben `running`; der eindeutige Index gilt nur für `running`, Warten hält also niemanden auf.

| | |
|---|---|
| Aktion | zusätzliche Funktion `waits(params, applied, env)` → `null` (weiter) oder `{ code, until, live: [{ key, state }] }`. Fehlt sie, wartet die Aktion nie |
| Übergänge | `running` → `waiting_human` → `running`; daraus auch `done` („Hier beenden“), `failed` (Frist um), `canceled` (Not-Aus) |
| Frist | eigene Spalte `wait_until`, 24 Stunden ab dem Warten. `expires_at` bleibt unberührt, es steckt in der Prüfsumme |
| Weiter | nur wenn der Server selbst sieht, dass es so weit ist; davor alle Prüfungen eines Schritts. Kein Knopf „Erledigt“ |
| Neustart | der Plan wartet weiter, `settleInterrupted` fasst ihn nicht an |
| Not-Aus, Bereich aus | Abbruch mit `cancelWait(params, applied, env)`: der Code wird ungültig |
| API | `POST /plans/:id/human` `{ digest, confirmation? }` → der Befehl, nur als Antwort auf diese Anfrage, nie in Ereignis, Protokoll oder Mitteilung. Eine andere Anmeldung bestätigt sich zuerst. `POST /plans/:id/finish` beendet das Warten |
| Zähler | „Freigaben“ zählt `open` und `waiting_human` |

**Aktionen eines Plugins.** Abschnitt `assistantActions` im `plugin.json`: feste Kennung, Felder, Risiko, Texte in beiden Sprachen. Nur bei `signature: "trusted"`. Der Kern bildet daraus einen Eintrag wie in `plans/actions/` mit der Kennung `<plugin>.<id>`,
setzt selbst Höchstrisiko `medium`, `confirm: "always"` und „nie allein“ und ruft den Hook `assistantAction({ action, call: "prepare" | "read" | "apply" | "verify" | "waits" | "undo", params, user })` mit Zeitgrenze auf, Antworten bereinigt. Weil `read` im Ablauf synchron ist, liest der Kern den Stand vorher und reicht den zuletzt
gelesenen weiter. Kennung und Version des Plugins gehören zu `params` und damit in die Prüfsumme: Eine neue Version macht einen alten Plan ungültig. Bereich dafür: `remote`, „Fernzugriff einrichten“. Er erscheint erst mit Paket 2, damit kein Schalter ohne Wirkung dasteht.

**Seite des Plugins.** `/plugins/gatecontrol-remote?focus=enroll:<name>` ist der vorgesehene Weg, den Namen vorauszufüllen (`focus` reicht der Kern schon an die Seite weiter, das Plugin wertet diese Art noch nicht aus).
