# MCP-Zugang für Claude in der Cloud – Vertrag

Claude in der Claude-App und in Cloud-Sitzungen benutzt den MCP-Zugang über das Internet, ohne Rechner im VPN. Grundlage ist `docs/feature-mcp.md`; hier steht, was anders ist. Vorgabe: **aus**. Solange es aus ist, ändert sich nichts, auch nicht am Webserver.

| Teil | Inhalt | Stand |
|---|---|---|
| 1 | Zugang ohne Rechner (`kind = 'cloud'`, Migration 198) und seine Regeln. Noch kein Weg, einen anzulegen, und kein Eingang | **vorhanden** |
| 2 | „Nachsehen“ je Abschnitt (`services/mcp/cloud.js`, Migration 199) und eigene Werkzeuge | **vorhanden** |
| 3 | Anmeldung (OAuth 2.1), Schlüssel, Zustimmungsseite (`cloudSignIn.js`, `routes/mcpCloud.js`, Migration 200), noch nicht erreichbar | **vorhanden** |
| 4 | Eingang: eigener Name im Webserver, Einschalten, Seite `/settings/mcp/cloud` (`cloudDoor.js`) | **vorhanden** |
| 5 | Ändern: Liste der Funktionen (`cloud.CHANGES`), vier Bereiche, Hinweis auf der Seite der Anfrage | **vorhanden** |

## Grundsätze

1. **Keine Regel beruht allein auf einer Adresse.** Woher ein Aufruf oder eine Bestätigung kommt, kann etwas zusätzlich sperren, nie etwas erlauben.
2. **Jede Änderung bestätigt die Person**, jedes Mal neu, mit dem einen Passkey, den sie für diesen Zugang festgelegt hat.
3. Was ein Zugang ohne Rechner nicht haben kann, ist aus, **egal was gespeichert ist**.

## Regeln (Teil 1)

Ein Zugang gehört zu einer Person, nicht zu einem Rechner: `peer_id` ist leer, `kind` ist `cloud`. Je Person gibt es einen; ein neuer ersetzt den alten. Anlegen: `accesses.addCloud`, erst nachdem die Person mit genau diesem Passkey bestätigt hat.

- **Bereiche** (`stage.CLOUD`): `web`, `outward`, `devices` und `home` stehen auf „Fragen“ oder „Aus“. Alle anderen sind aus. `accesses.areasOf` geht dafür immer durch `stage.cloudAreas`, auch wenn in der Tabelle etwas anderes steht. Wer einen anderen Wert schickt, bekommt `invalid`.
- **Nur, was eingetragen ist:** Nachsehen steht in `cloud.SECTIONS`, Ändern in `cloud.CHANGES`, Funktion für Funktion. Alles andere ist zu, auch jede neue. Geprüft wird beim Auflisten, beim Vorschlagen, bevor die Funktion etwas nachsieht, und vor jedem Schritt. Was bewusst draußen bleibt, steht in `cloud.CLOSED`. Ein Test schlägt fehl, solange eine Funktion in keiner der Listen steht.
- **„Allein“ gibt es nicht**, auch nicht für gelockerte Funktionen.
- **Kein Zugriff auf Zeit und nichts Persönliches**: `grants.start` lehnt ab, `grants.live` ist immer leer.
- Was zu ist, wird abgelehnt, **bevor** die Funktion etwas nachsieht (`requests.prepared`).
- **Bestätigen** (`requests.passkeyFor`, `reauth.begin` mit `passkey`): nur der festgelegte Passkey, kein anderer der Person und kein Code der 2FA-App. Fehlt er, heißt es `other_passkey`. Das gilt auch für jede Lockerung. Nimmt die Person selbst etwas zurück, gilt jeder Faktor, der hier zählt; das geht auch, wenn der Zugang oder der Bereich aus ist.
- „Von diesem Rechner aus nicht“ (`same_computer`) entfällt, denn es gibt keinen. An seine Stelle tritt der festgelegte Passkey.

## Nachsehen (Teil 2)

Der Bereich `read` bleibt für diesen Zugang aus. An seine Stelle treten fünf Abschnitte, die die Person einzeln erlaubt (`sees` am Zugang):

| `sees` | Inhalt |
|---|---|
| `state` | Zustand und Störungen: Auslastung, Updates, Sicherungen, Warnungen und Fehler der Protokolle |
| `addresses` | Webadressen, Domains und Zertifikate |
| `devices` | Geräte, Gateways und Verbünde |
| `home` | Heimnetz: Adressvergabe, Internet, Notleitung, Funk |
| `plugins` | welche Plugins es gibt und ob sie laufen |

- **Von Hand zugeordnet** (`cloud.SECTIONS`). Eine neue Funktion im Verzeichnis gibt es hier erst, wenn jemand sie einträgt. Personen, Anmeldung, Schutz, Schlüssel, Speicherziele, Orte, Kameras und die Einstellungen von Plugins stehen in keinem Abschnitt.
- **Weniger in den Antworten** (`cloud.trim`): Wer eine Webadresse wann öffnen darf, die Adressen des Servers im Internet, Standorte, Kameras, Sensoren und Lampen fehlen, ebenso, wer den DNS-Schutz angehalten hat. Störungen und das Server-Protokoll nennen die Webadresse nur, wenn auch `addresses` erlaubt ist.
- **Geht ein Abschnitt weg**, sind auch die aufgehobenen Teile langer Antworten weg.
- **Wer gerade online ist**, fehlt bei allen Geräten, die einer Person gehören, auch bei denen der Person selbst.
- **Protokolltexte** durchlaufen dieselben Filter wie im VPN. Ein Name, der im Satz steht, bleibt stehen.
- Höchstens 200 Abfragen je Stunde (im VPN 600).
- Ein Abschnitt kommt nur mit dem festgelegten Passkey dazu und geht ohne Bestätigung weg.
- **Werkzeuge:** ohne `gc_web_address`, mit eigener Anleitung für das Modell. `gc_find` und `gc_describe` nennen nur, was es für diesen Zugang gibt.

## Anmeldung (Teil 3)

Code: `services/mcp/cloudSignIn.js`, `routes/mcpCloud.js`, Seite `/settings/mcp/connect/<Nummer>` (`claude-connect.js`). Solange in `mcp_cloud` nichts eingeschaltet ist, gibt es nichts davon.

**Eigener Name.** Unter ihm gibt es nur diese Wege, alles andere ist 404, auch GateControl selbst, und auch, solange alles gestoppt ist:

| Weg | Inhalt |
|---|---|
| `POST /mcp/<Kennung>` | MCP, nur mit Schlüssel. Ohne: 401 mit dem Verweis auf die Auskunft |
| `GET /.well-known/oauth-protected-resource/mcp/<Kennung>` | Auskunft nach RFC 9728 |
| `GET /.well-known/oauth-authorization-server/mcp/<Kennung>` | Auskunft nach RFC 8414 |
| `POST /oauth/token`, `POST /oauth/revoke` | Schlüssel holen, zurückgeben |

Antwort bekommt nur, wer von einer Adresse verbunden ist, die Anthropic für Connectors veröffentlicht (`cloudRange.js`, mit `sender` aus `utils/doors.js`). Ist nicht bekannt, wer verbunden ist, gibt es 404. Das ist eine Schranke zusätzlich: Von dort kommen alle, die Claude benutzen.

`GET /oauth/authorize` liegt auf der Adresse der Verwaltung, denn dort meldet sich die Person an.

**Ablauf.** Die Person öffnet für 30 Minuten (`open`) und legt dabei ihren Passkey fest. Sie bekommt eine Adresse mit zufälliger Kennung (26 Zeichen). Claude schickt ihren Browser zu `/oauth/authorize`, sie sieht die Zustimmungsseite, wählt die Abschnitte und bestätigt mit genau diesem Passkey. Danach ist das Fenster zu.

- **Ein Client:** die Kennung und die Rückadresse, die Anthropic veröffentlicht, fest im Code. Keine Registrierung, nichts wird dafür aus dem Netz geholt. Passt etwas nicht, gibt es dieselbe Seite wie für eine Adresse, die es nicht gibt, und keinen Weg zurück.
- **Nur für die Person**, der die Adresse gehört. Andere, auch Administratoren, bekommen `not_found`.
- **Code:** 60 Sekunden, einmal, mit PKCE (`S256`). Auch ein falscher Versuch verbraucht ihn. Kommt ein benutzter wieder, endet der Zugang.
- **Schlüssel** (`gcc_`): 15 Minuten, nur unter der eigenen Kennung. Die übrige API und `/mcp` im VPN kennen ihn nicht.
- **Auffrischung** (`gcr_`): bei jeder Benutzung ein neues Paar, 14 Tage ohne Benutzung, nie länger als der Zugang. Kommt ein verbrauchter wieder, geht der Zugang aus, und die Person hört davon (`reused`). Ausnahme: Ging die Antwort verloren oder fragten zwei zugleich, gibt es dieselbe Antwort noch einmal, nie ein zweites Paar: binnen 30 Sekunden, und sobald das neue Paar benutzt ist, binnen 5. Hätte sie ein anderer bekommen, hätten beide dieselben Schlüssel. Mit der nächsten Erneuerung fällt das auf, spätestens nach etwa 15 Minuten, und der Zugang geht aus. Die Grenze: Wer schon einen gültigen Schlüssel hat, aus den Adressen von Claude kommt und jedes Mal binnen 5 Sekunden mitfragt, fällt nicht auf. Lesen ist auf 200 Abfragen je Stunde begrenzt, und jede Änderung braucht den Passkey.
- **Die Kennung** bleibt, solange die Person verbunden ist. Danach gibt es beim nächsten Öffnen eine neue.
- **Gezählt** wird nach dem, was ein Aufruf mitbringt: je Zugang, je Kennung, und alles andere zusammen. Wer weder Schlüssel noch Kennung hat, verbraucht niemandem etwas.
- Gespeichert werden nur Prüfsummen. Keine der Tabellen steht in einer Sicherung.

**Alles ungültig** macht: ausschalten, entfernen (dann ist auch die Kennung weg), „Alles stoppen“, eine geänderte Anmeldung, und eine eingespielte Sicherung. Nach ihr ist auch der Eingang aus.

## Eingang (Teil 4)

Code: `services/mcp/cloudDoor.js`, Seite `/settings/mcp/cloud` (`cloudPage` in `claude-code.js`).

- **Einschalten** kann ein Administrator, nur mit einem Passkey, der schon zählt, und nicht von einem Rechner aus, auf dem Claude arbeitet (`same_computer`, wie „Wieder erlauben“). Die Bestätigung gilt für genau diesen Namen und diesen Passkey. Wer danach selbst verbinden will, öffnet ebenso, ohne Namen.
- **Name** (`check`): gültig, frei (Routen, Hosts und ihre weiteren Namen, Verwaltung, Portal, VPN-Namen), im Internet auf diesen Server gerichtet, CAA erlaubt das Zertifikat. Ein Platzhalter-Eintrag genügt. Geprüft wird vor der Bestätigung und noch einmal beim Einschalten. Solange er vergeben ist, bekommt ihn niemand sonst: keine Route, auch keine Portweiterleitung, kein Host, kein Portal (`routeDomainPolicy`, `routes.assertDomainAvailable`, `portalConfig`).
- **Webserver** (`site`): ein Eintrag nur, solange es an ist. Er lässt die Wege aus `PATHS` durch, nur über https und nur von den Adressen aus `cloudRange.js` (`remote_ip`). Alles andere ist 404. Übernimmt der Webserver ihn nicht, bleibt es aus (`web_server`).
- **Absender**: Node prüft dieselben Adressen noch einmal (Teil 3).
- **Merkmal**: Der Webserver sagt mit jedem Aufruf unter diesem Namen `X-GC-Cloud` und setzt den Host fest. Auf allen anderen Wegen nimmt er es weg, am Port verschwindet es auch (`utils/doors.js`). Node gibt nur damit Antwort, und alles andere, worin der Name in irgendeiner Schreibweise steht, bekommt 404. So ist GateControl selbst unter diesem Namen nie da, auch nicht in dem Moment, in dem es ausgeschaltet wird.
- **IP-Sperre**: Die Adressen von Claude teilen sich alle, die Claude benutzen. Unter diesem Namen zählen dort deshalb weder 404 noch 429, und eine Sperre von selbst oder aus einer Liste gilt hier nicht, auch keine der Web-Firewall (`claude()` in `ipBlock.js`, `wafBans.banRoute`). Was ein Administrator in einer der beiden Listen von Hand sperrt, gilt auch hier. An allen anderen Namen und für alle anderen Adressen bleibt die Sperre, wie sie ist. Die Grenzen stehen in `mcpCloudLimiter`.
- **Köpfe**: Antworten unter diesem Namen tragen nichts von dem, was die übrige Anwendung mitschickt.
- **Ausschalten** kann jeder Administrator ohne Bestätigung. Es gilt für alle und sofort: Schlüssel weg, Zugänge aus, Fenster zu. Danach folgt der Webserver.
- **API**: `GET /cloud`, `POST /cloud/name`, `POST /cloud/open/confirm`, `POST /cloud/open`, `DELETE /cloud/open`, `DELETE /cloud`. Die Adresse einer Person sieht nur sie selbst, und nur, solange das Fenster offen ist.

## Ändern (Teil 5)

Jede Änderung fragt, mit dem festgelegten Passkey (Teil 1). Dazu kommt:

- **Von Hand aufgezählt** (`cloud.CHANGES`, Teil 1). Draußen bleiben mit Absicht: Löschen, wer hineinkommt und die Anmeldung davor, Schutz samt Werbefilter und WLAN-Wächter, Personen und ihre Geräte zu Hause, Standorte, alles zu Zigbee, Sensoren, Lampen und Fernseher, Server, Sicherungen und alles für den eigenen Rechner.
- **Zurücknehmen:** Was Claude geändert hat, kann es mit `gc_undo` zurücknehmen, wieder mit Bestätigung. Was es angelegt hat, nicht, denn das wäre Löschen. Das macht die Person im Protokoll.
- **Vier Bereiche.** `web` gibt es nur hier: Webadressen ändern, ohne sie zu öffnen. Was ins Internet öffnet, ist `outward` und braucht `web` dazu. Das entscheidet die Wirkung im Einzelfall, auch beim Zurücknehmen.
- **Auch über Umwege:** Führt eine offene Webadresse über einen Verbund, ein Gateway oder ein Gerät und ändert sich dort, wohin sie führt, ist das ebenfalls ein Öffnen (`opens` im Plan, `behind.openOf`): Es braucht `outward`, steht allein in der Anfrage, und die Seite nennt die Adressen. Nimmt eine Änderung im Einzelfall Schutz weg (`unprotects`), zum Beispiel am Werbefilter vorbei, gibt es sie hier nicht.
- **Nur, wo Claude auch sehen darf** (`stage.SEEN`). Geht ein Abschnitt weg, geht sein Bereich mit und kommt nicht von selbst wieder.
- **Zustimmungsseite:** ein Schalter „Änderungen vorschlagen“, am Anfang aus. Er gilt für die gewählten Abschnitte, nie für `outward`.
- **Seite der Anfrage:** Sie sagt oben, dass die Anfrage über das Internet kam und dass GateControl das Gerät nicht kennt, und welcher Passkey gilt.

## Ende

Nach 30 Tagen (`expires_at`; ohne Zeitpunkt gilt er als abgelaufen), bei jeder Änderung an der Anmeldung der Person, mit „Alles stoppen“, nach dem Einspielen einer Sicherung und wenn ihn jemand ausschaltet.

**Aus bleibt aus:** Kein Schalter und kein „Wieder erlauben“ bringt ihn zurück. Die Person verbindet Claude neu. Offene Anfragen verfallen mit ihm.

Das gilt auch für die kurze Zeit, bis er nach einer geänderten Anmeldung oder nach Ablauf ausgeschaltet ist: Lockern geht dann nicht mehr. Solange alles gestoppt ist, entsteht kein neuer. Ersetzt ein neuer den alten, verfallen dessen Anfragen.

Die Tabelle `mcp_accesses` steht in keiner Sicherung und in keiner Kopie vor einer Migration.
