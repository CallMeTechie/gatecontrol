# Gerät und Zugang gehören zusammen

Ein Gerät im VPN (`peers`) und der Zugang seiner App (`api_tokens`) wurden bis
1.383 getrennt verwaltet. Jetzt gilt: Was mit dem einen geschieht, gilt auch für das andere. Umsetzung: `services/deviceAccess.js`.

## Regeln

| # | Was jemand tut | Gerät im VPN | Zugang der App |
|---|---|---|---|
| 1 | Gerät löschen (einzeln, mehrere, Assistent, Claude Code) | weg | alle daran gebundenen Zugänge werden widerrufen, in derselben Transaktion |
| 2 | Gerät ausschalten, oder es läuft ab | aus | ruht: nur die Aufrufe unter „Was ein ruhendes Gerät darf“ |
| 2 | Gerät wieder einschalten | an | gilt sofort wieder, ohne neue Einrichtung |
| 3 | Zugang widerrufen, eigenes Gerät sperren | wird ausgeschaltet, wenn danach kein anderer Zugang daran hängt | weg |
| 4 | Konto deaktivieren | alle Geräte der Person werden ausgeschaltet; gemerkt wird, welche davon an waren | ruht: die Apps bekommen 503 `account_disabled`, alles andere 403 |
| 4 | Konto aktivieren | nur die gemerkten gehen wieder an, soweit die Lizenz es erlaubt | gilt wieder |
| 5 | Person löschen | ihre Geräte werden ausgeschaltet und bleiben ohne Besitzer in der Liste, Gateways bleiben an | alle Zugänge der Person und alle auf diesen Geräten enden, in derselben Transaktion |

**Geräte der Person** sind die mit `peers.user_id` und die, an denen ein Zugang der Person hängt. Hängt an einem Gerät auch
der Zugang einer anderen aktiven Person, bleibt es an. Abgelaufene Geräte gehen beim Aktivieren nicht wieder an.

**Kein Ausschalten bei Regel 3**, wenn der Zugang nur ersetzt wird: Beim neuen Einrichten desselben Geräts
(`clientEnrollment`) wird der alte Zugang erst widerrufen, wenn der neue da ist. Dann hängt noch einer daran.

## Warum ein Gerät aus ist, und was es wieder einschaltet

`peers.off_reason` sagt, wer es ausgeschaltet hat. Nur derselbe Weg schaltet es von selbst wieder ein:

| `off_reason` | aus, weil | geht an mit |
|---|---|---|
| `access` | sein letzter Zugang endete (gesperrt, widerrufen, Person gelöscht) | neuer Einrichtung oder von Hand |
| `account` | das Konto seiner Person deaktiviert ist | dem Konto; benutzen es mehrere, mit dem ersten von ihnen |
| `directory` | der Verzeichnisabgleich die Person deaktiviert hat | dem Abgleich, auch ein Gerät ohne App |
| leer | jemand es von Hand ausgeschaltet hat, oder es abgelaufen ist | nur von Hand |

Endet der Zugang eines Geräts, das schon aus ist, wird daraus `access`. Schaltet jemand von Hand, gilt nur noch die Hand. Wer ein Gerät
sperrt oder von Hand schaltet, während ein Konto deaktiviert ist, entscheidet also endgültig, auch gegenüber dem Verzeichnisabgleich.

**Neue Schlüssel:** Endete der Zugang, bekommt das Gerät neue WireGuard-Schlüssel, bevor es auf irgendeinem Weg wieder angeht
(`peers.new_keys`, `freshKeys`). Lassen sie sich nicht erzeugen, bleibt es aus. Die Oberfläche sagt vorher, dass eine neue Einrichtung nötig ist.
Eingeschaltet wird nur mit `new_keys = 0` in derselben Anweisung. Endet der Zugang währenddessen noch einmal, gibt es wieder neue Schlüssel.
Nimmt jemand „Handy einrichten“ des KI-Assistenten zurück, gilt dasselbe (`shut`).

**App-Zugang früher beendet:** Vor dieser Regel blieb ein Gerät im VPN, wenn sein App-Zugang gesperrt oder widerrufen wurde. Solche Geräte stehen
auf der Seite „Benutzer“ (`accessEnded`), auch ausgeschaltete, denn sie kämen mit ihren alten Schlüsseln wieder hinein. Erkannt werden sie am
Protokoll (`token_deleted`, eingelöste Codes, Registrierung) und an der App-Version, die ein Gerät gemeldet hat. „Abschalten“ ist `shut`, „Ist in
Ordnung“ merkt es sich, von selbst passiert nichts. Beides gilt für immer, auch ohne das Protokoll und nach dem Einspielen einer Sicherung. Administratoren bekommen einmal eine Mitteilung (`devices_access_ended`). Geräte, von denen
keine App bekannt ist, werden nur gezählt (`plain`): Eine WireGuard-Datei ist normal.

**Freigaben eines Geräts** (`services/deviceGrants.js`): Einträge in der Zugriffsliste einer Webadresse und IP-Filter, die genau seine
VPN-Adresse erlauben, galten der Person, die es benutzt hat.

| Wechsel | Freigaben |
|---|---|
| zu einer anderen Person, einzeln oder mehrere, auch über „keiner Person“ | fallen weg |
| zur selben Person, auch nach einer Sperre und über „keiner Person“ oder das Haushaltskonto | bleiben |
| Person gelöscht, Gerät gelöscht | fallen sofort weg, auch für das nächste Gerät mit dieser Adresse |
| Gerät, das noch nie jemandem gehörte, bekommt seine erste Person; Gateways immer | bleiben |
| nicht bekannt, wem es gehörte (beim Update ohne Besitzer oder beim Haushaltskonto) | fallen weg, außer die Rückfrage behält sie (`keep_unknown`) |

Zeitregeln am Gerät, sperrende IP-Filter und Filter für ganze Netze bleiben. Wird eine Erlaubnisliste dabei leer, bleibt der Filter
an und lässt niemanden hinein; Sperrlisten werden nie angefasst. Rechte auf Dienste hängen am App-Zugang oder an der Person,
Zuweisungen an Plugins führen zum Gerät hin. Eine leere Liste lässt niemanden hinein (`docs/groups.md`). Die Dialoge nennen die Adressen
vorher (`POST /peers/owner-impact`), das Protokoll nachher (`peer_grants_removed`). Übernimmt der Webserver es nicht, sagt die
Antwort `web_pending`, und GateControl versucht es weiter. `peers.last_user_id` ist die letzte Person; beim Update nur die heutige,
0 heißt: nicht bekannt. Auch ein eingelöster Code gibt ein Gerät ohne Besitzer seiner Person, und ein App-Zugang nimmt sein Gerät mit, wenn er zu
einer anderen Person geht. Benutzen es mehrere, muss die Anfrage sagen, ob es mitgeht (`device`, sonst 409 `DEVICE_SHARED`;
Vorschau `POST /tokens/:id/owner-impact`). Adressen für bestimmte Personen erreicht jedes Gerät, das ihnen
gehört oder auf dem sie einen App-Zugang haben, und damit alle, die es benutzen; der Dialog sagt das. App-Zugänge anderer Personen bleiben auf dem
Gerät, außer `end_accesses` beendet sie (Vorgabe im Dialog), auch die ohne Person. Der Zugang des Haushaltskontos bleibt immer; die Vorschau meldet ihn
(`household`, die Namen der Geräte), und der Dialog kommt dann auch, wenn nichts wegfällt. `anew` heißt: Ohne die anderen Zugänge bleibt dem Gerät keiner, es muss neu eingerichtet werden. Besitzer, Freigaben, Zugänge und das Sperren mit neuen Schlüsseln ändern sich
in einer Transaktion (`deviceGrants.give`, `deviceAccess.endOthers`); VPN, Webserver und Mitteilungen folgen, ein Fehler dort lässt nichts offen. Verglichen wird unabhängig von der Schreibweise im IP-Filter.

**Lizenz:** Eine neue Lizenz schaltet keine Geräte ein, deren Person deaktiviert ist (`waitingForPerson`). Sie kommen mit dem Konto zurück,
soweit die Lizenz es erlaubt.

**Sicherung einspielen:** Danach gilt der Stand der Datei. Geräte, die seitdem gesperrt oder gelöscht wurden, kommen damit wieder ins VPN; das
steht im Dialog. Dateien von vorher kennen `off_reason` und `new_keys` nicht, dann gilt die Vorgabe der Spalte (`older` in
`backup.js`, `tests/backup_columns.test.js` prüft es für jede Spalte).

**Codes:** Offene Codes für das Gerät verfallen beim Sperren, auch einer, der gerade eingelöst wird. Ist ein Gerät von Hand ausgeschaltet,
richtet ein Code die App ein, das Gerät bleibt aus, und das steht beim Code.

**Währenddessen:** Wird ein Gerät gerade eingerichtet, während sein Zugang endet oder das Konto deaktiviert wird, bleibt davon nichts übrig.

**Übernimmt WireGuard eine Änderung nicht**, sagt die Antwort `vpn_pending`, es steht unter „Probleme“, und GateControl versucht es alle 30
Sekunden weiter. Beim Start nimmt es Geräte heraus, die aus sind und noch in der laufenden Schnittstelle stehen.

**Eigenes Gerät sperren** (Portal) beendet alle Zugänge dieser Person auf dem Gerät. In der Verwaltung endet genau der eine.

Was die App ohne Anmeldeseite geöffnet hat (`route_auth_sessions.token_id`), und das Portal auf dem Gerät, gelten nur, solange
Zugang und Gerät gelten. Beim Update enden solche Anmeldungen einmal; die App öffnet die Adresse neu.

## Was ein ruhendes Gerät darf

Die Apps erfahren über diese Aufrufe, dass das Gerät aus ist, und dass es wieder an ist:

| Aufruf | Warum |
|---|---|
| `GET /client/ping` | 401 heißt für die Android-App „Einrichtung löschen“. Er muss also weiter 200 sagen |
| `GET /client/peer-info`, `POST /client/heartbeat` | tragen `enabled` / `peerEnabled` |
| `GET /client/policy` | Vorgaben der Verwaltung für die App |
| `POST /client/mcp/token` | sagt dem Linux-Agent selbst `no_access`, gibt keinen Schlüssel |
| `GET /client/home-network` | sagt für ein ausgeschaltetes Gerät immer „nein“ |
| `GET /client/push` | nur `hello` (ohne Themen, Ruhezeiten und Zahl der Nachrichten) und `control`: so kommt „wieder an“ sofort an |
| `GET /client/update/*` | eine neue Version schadet nicht |

Alles andere, auch `GET /client/config`, `POST /client/register`, Portal-Link, Weiterleitungen öffnen und alle Wege der
Plugins, antwortet **503** mit `{ "ok": false, "error": "device_disabled" }` und `Retry-After: 300`.

### Warum 503 und nicht 401 oder 403

Nachgelesen in den Quellen der Apps:

| App | bei 401 | bei 403 | bei 5xx |
|---|---|---|---|
| Android: Prüfung des Zugangs (`VpnViewModel.validateToken`) | löscht die Einrichtung | behält sie; Versionen vor 1.12.2 löschen sie | behält sie |
| Android: offline gespeicherte Dateien (`DriveOfflineStore`) | löscht sie | löscht sie | versucht es später |
| Android: Push (`PushRetryPolicy`) | hört auf bis zur neuen Einrichtung oder zum Neustart | ebenso | versucht es weiter |
| Windows: Push (`push-client.js`) | hört auf bis zur neuen Einrichtung | ebenso | versucht es weiter |
| Linux: Push (`agent.go`) | meldet „neu einrichten“, versucht es selten | versucht es weiter | versucht es weiter |

Ausgeschaltet ist vorübergehend: Nichts auf dem Gerät soll dadurch verloren gehen. Wer ein Gerät für immer aussperren will,
löscht oder sperrt es. Dann kommt 401, die Android-App löscht ihre Einrichtung und offline gespeicherte Dateien.

Ein schon offener Push-Kanal bekommt `control: peer_state` wie heute und bleibt offen, liefert aber keine Nachrichten.

## Ablehnungen: feste Codes

Die Texte in `error` sind für Menschen und zum Teil übersetzt. Programme lesen `code`. Alte Apps lesen weiter `error`, darum
bleiben Status und Text, wie sie sind, und ein neuer Code kommt nur dazu. Über den Zugang selbst entscheiden nur diese Codes.
Ein 401 oder 403 ohne bekannten Code ist eine Störung: Die App behält ihre Einrichtung und fragt später wieder. Was eine
einzelne Funktion absagt (`no_user`, `direct_not_allowed` …), steht bei ihr.

| Status | `code` | wann |
|---|---|---|
| 401 | `unauthorized` | kein gültiger Zugang. Unbekannt, abgelaufen und widerrufen sehen gleich aus |
| 401, 403 | `token_required` | der Aufruf braucht den Zugang einer App, keine Sitzung |
| 403 | `account_disabled` | der Zugang stimmt, sein Konto ist aus (unter `/api/v1/client` stattdessen 503) |
| 403 | `scope_required` | der Zugang darf das nicht |
| 403 | `not_registered` | der Zugang hängt noch an keinem Gerät |
| 403 | `wrong_peer` | er hängt an einem anderen Gerät als dem gefragten |
| 403 | `already_registered` | beim Anmelden des Geräts: er hängt schon an einem anderen |
| 403 | `fingerprint_required` | Gerätebindung: die Kennung des Rechners fehlt |
| 400 | `fingerprint_invalid` | Gerätebindung: die Kennung hat nicht die richtige Form |
| 403 | `binding` | Gerätebindung: der Zugang gehört zu einem anderen Rechner |
| 403 | `admin_required`, `session_required` | Verwaltung: nur mit der Rolle Administrator, nur mit einer Anmeldung im Browser |

Wer keinen gültigen Zugang mitschickt, erfährt nie mehr als `unauthorized` oder `token_required`, insbesondere nicht, ob es
ein Konto gibt oder ob es gesperrt ist.

Ältere Wege der App-Schnittstelle nennen den Code nur in `error` (`{ "ok": false, "error": "scope_required" }`). Apps nehmen
`code`, und wenn es fehlt, `error`.

Keine Ablehnung, sondern vorübergehend, mit `Retry-After`: 503 `device_disabled`, 503 `account_disabled` und 503
`address_blocked` (IP-Sperre, `services/ipBlock.js`).

## Besondere Geräte

- **Gateways** haben einen eigenen Zugang (`gateway_meta`), nicht `api_tokens`. Ausgeschaltet antwortet er schon heute 403
  `gateway_disabled`. Daran ändert sich nichts. Konto deaktivieren schaltet kein Gateway aus, auch wenn es der Person gehört:
  Daran hängen alle im Haus.
- **Fernseher** gehören dem Haushaltskonto. Regel 1 bis 3 gelten. Wird das Konto einer Person deaktiviert, trifft sie das nicht;
  eine persönliche Anmeldung darauf endet wie bisher mit dem Konto.
- **Linux-Agent:** wie jede App. Nach dem Widerruf meldet er „neu einrichten“. Fällt das VPN weg, bleibt der Rechner
  über sein Heimnetz erreichbar, wenn dort ein Weg offen ist. Sonst hilft nur die Konsole.
- **CON10ER** hat einen Zugang ohne Gerät (`installation_id`). Er ist von allen Regeln ausgenommen, auch von der Liste unten.
- **Zugänge ohne Gerät** (Skripte, API) haben nie eines gehabt oder ihres vor dieser Änderung verloren: siehe Altbestand.
- **Zugang für Claude Code** (`mcp_accesses`) hängt am Gerät und endet mit ihm, wie heute.

## Firmenverzeichnis

`directory/sync.js` macht Regel 4 schon: Es merkt sich in `directory_links.disabled_peer_ids`, was es ausgeschaltet hat, und
widerruft dazu die Zugänge. Das bleibt so: Kommt die Person zurück, gehen genau diese Geräte wieder an, auch ohne
App, die Zugänge nicht. Ausnahme: Hat inzwischen jemand ein Gerät gesperrt oder von Hand geschaltet, bleibt es, wie es ist. Gelöscht wird
dort nie jemand.

## Altbestand

Zugänge ohne Gerät werden **nicht** von selbst widerrufen: Aus den Daten lässt sich nicht sicher sagen, ob ein Zugang sein
Gerät verloren hat oder nie eines hatte. Auf der Seite „Benutzer“ steht ein Hinweis
„Zugänge ohne Gerät“ mit einer Liste: Name, Person, zuletzt benutzt, „Ist in Ordnung“ und „Widerrufen“. Darin stehen Zugänge,
die eine App eingerichtet hat (`enrolled = 1`) oder die nur Rechte der Apps haben und schon benutzt wurden. Beim ersten Start
steht ihre Zahl einmal im Protokoll. Nichts davon wird beim Update gesperrt.

In derselben Liste stehen Geräte, die noch an sind, obwohl das Konto ihrer Person deaktiviert ist, mit „Abschalten“. Solange es solche
gibt, steht das im Dashboard unter „Probleme“. Abgeschaltet kommen sie mit dem Konto zurück.

**Nicht erfasst** sind Anmeldungen in einem Browser (Verwaltung, Webadressen mit eigener Anmeldung): Dort ist kein Gerät bekannt. Die
Rückfrage beim Sperren und das Handbuch nennen den Weg, sie zu beenden.

## Texte

Jede Rückfrage sagt: „Das Gerät kommt danach weder in die App noch ins VPN“, und ob danach eine neue Einrichtung nötig ist. Ist es das
Gerät, über das die Person gerade verbunden ist, steht das dabei. Beim Löschen einer Person nennt der Dialog die Geräte mit Namen,
Webadressen, die dorthin führen, Rechner von Claude Code und Gateways.
