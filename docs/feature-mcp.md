# Zugang für Claude Code (MCP) – Vertrag

Claude Code auf einem Linux-Rechner mit GateControl-Agent verwaltet GateControl: nachsehen und „nur im VPN“ allein, alles nach außen oder schwer
Umkehrbare erst nach Bestätigung am Handy, auf Wunsch zeitlich begrenzt ohne Rückfragen. Nach dem Update ist alles **aus**. Lizenz: `api_tokens`.

| Teil | Inhalt | Stand |
|---|---|---|
| A | dieser Vertrag, `src/utils/principal.js` | **vorhanden** |
| B | Zugänge, Anfragen, Bestätigung, Not-Aus (`src/services/mcp/`, `src/routes/api/mcp.js`, Migration 185), noch ohne Eingang und ohne Funktionen | **vorhanden** |
| C | Verzeichnis (`services/mcp/catalog/`), 188 lesende Funktionen, davon 30 `personal`, Verteiler (`dispatch.js`), Formfilter (`shape.js`), Freitext (`cleaner.js`) | **vorhanden** |
| D | Eingang `/mcp` (`src/routes/mcp.js`, `services/mcp/{keys,protocol,tools,reads}.js`, Migration 186), Lesen; Seite „Claude Code“ je Rechner | **vorhanden** |
| E | Ändern mit Bestätigung und Rückgängig (`catalog/changes/`, `gc_change`, `gc_wait`, `gc_undo`, Migration 187) | E1 **vorhanden**: Ablauf, Bestätigungsseite, Protokoll mit „Rückgängig“ und zwei Funktionen (`peers.rename`, `routes.switch`). E2 **vorhanden**: Webadresse anlegen und schließen (`web.js`), „Lieber mit Anmeldung davor“, Domain je Zugang, Bremse (`brake.js`), Migration 188 |
| F | die übrigen Funktionen, in Gruppen | F1 **vorhanden**: Geräte und Gateways im Alltag (`devices.js`, `gateways.js`). F2 **vorhanden**: Webadressen und Hosts (`addresses.js`, `hosts.js`). F3 **vorhanden**: Wer hineinkommt (`entrance.js`). F4 **vorhanden**: Heimnetz im Alltag (`home.js`). F5a, F5b **vorhanden**. F6 **vorhanden**: Verbünde und Gateway-Update (`pools.js`, `updates.js`). F7 **vorhanden**: Sicherung und Updates (`backups.js`). F5c, F7 bis F12 geplant |
| G | Persönliches je Art, Zugriff auf Zeit | fertig |
| H | Funktionen der Plugins | geplant |

Was als geplant gekennzeichnet ist, gibt es noch nicht. Der Agent (`gatecontrol-linux-agent`) baut auf „Agent und Server“ auf; dieser Abschnitt ist mit A fest,
Änderungen daran nur noch ergänzend.

## Grundsätze

1. **Die Grenzen gehören dem Menschen.** Einstellungen des Zugangs, Anfragen entscheiden, Zugriff auf Zeit und Aufheben des Not-Aus gehen nur in einer angemeldeten Browser-Sitzung.
   Kein Weg des Zugangs führt dorthin: nicht das Verzeichnis, nicht der Plugin-Weg, nicht mehrere Schritte zusammen, nicht die normale API.
2. **Nicht beschrieben heißt nicht aufrufbar.** Lässt sich bei einer beschriebenen Funktion die Wirkung nicht bestimmen, wird gefragt, auch bei GET und im Zugriff auf Zeit.
3. **Geheimnisse gehen nie an das Modell.** Es kann sie setzen und erneuern, lesen kann es sie nicht.
4. **Bestätigt wird genau das, was dasteht**, einmal, und nur wenn sich seitdem nichts geändert hat.
5. **Höchstens die Rechte der Person**, der der Zugang gehört, bei jedem Schritt neu geprüft, und nie an ihrer eigenen Anmeldung.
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

Nicht gemessen: Wächter nach dem ersten Dienstaufruf, was außerhalb des Verwaltungs-Routers hängt (`/api/v1/events`, `/gateway`, `/portal`, CON10ER, Teile von `/client`), Prüfungen in den Plugins und
Unterschiede im Inhalt einer Antwort, bis auf die Fälle in `tests/api_person_fields.test.js`.

Gemessen damit (alle Lizenzmerkmale an): 661 Verwaltungs-Endpunkte in 42 Bereichen, 246 davon GET; 473 lassen nur eine Browser-Sitzung zu (162 GET), 188 auch einen Schlüssel mit `full-access`.

### Was Claude ist (Teil C)

Ein vierter Wert `claude` mit `accessId`, `userId` und `requestId`. Setzen kann ihn nur der interne Verteiler, über eine `WeakMap` je Anfrage im selben Modul, nicht über ein Feld an `req`.
Die Folgen sind absichtlich ungleich:

- `personId(req)` ist für Claude `null`. Was nur ein Mensch darf, fragt danach (`requirePerson`) und lehnt ab. `actorId(req)` nennt die Person, in deren Namen gehandelt wird, und gilt für beide.
- `requireAdminSession` lässt Claude mit den Rechten der Person durch, damit nicht jeder der 473 Endpunkte einzeln geöffnet werden muss. Ob die Funktion erlaubt ist, hat davor die Stufe entschieden. Was gesperrt ist, hat zusätzlich `requirePerson`;
  `tests/mcp_dispatch.test.js` ruft jeden gesperrten Endpunkt am Verzeichnis vorbei auf und verlangt eine Ablehnung.
- `isToken(req)` ist für Claude `false`. Der CSRF-Schutz greift also, und wo nur Schlüssel ausgeschlossen sind, käme Claude durch. Deshalb darf **nur** der Verteiler einen Handler so aufrufen,
  und nur für eine Funktion aus dem Verzeichnis, deren Stufe gerade geprüft ist.

**Erledigt vor E:** `services/remote/facade.js` (`middleware`), `routes/api/rdp.js` (`appOnly`) und `routes/api/plugins.js` (`originOf`) lasen „kein Schlüssel“ als „Browser“. Sie fragen jetzt nach der Person; wer beides nicht ist,
bekommt 403 oder keine Herkunft (`tests/mcp_neither.test.js`).

**Pflicht je Funktion:** 130 Zeilen in 41 Dateien der Verwaltungs-API und dazu `confirmIdentity`, `gatewaySsh/access` und `twoFactorPolicy` lesen `req.session.userId` als **handelnde** Person, nicht als
Wächter. Ohne Sitzung brechen sie ab. Sie werden je Bereich umgestellt, wenn seine Funktionen dazukommen (C, E, F). Eine Browser-Sitzung wird nicht nachgeahmt.

## Zugang (Teil B)

Code: `services/mcp/` mit `stage.js` (Stufe, rein), `store.js` (Tabellen), `accesses.js`, `requests.js` (Ablauf), `notices.js`, `functions.js` (Verzeichnis, bis C leer) und `index.js`.
Tests: `tests/mcp_stage.test.js`, `tests/mcp_requests.test.js`.

Ein Zugang gilt für **eine Person, einen Rechner, ein Konto** auf diesem Rechner. Anlegen kann ihn nur eine Person mit Rolle Administrator für einen Rechner, der ihr gehört oder keinem anderen,
und nur mit einem Faktor, der schon zählt.

| Bereich `area` | Inhalt | wählbar | Vorgabe |
|---|---|---|---|
| `read` | Nachsehen: Zustand, Listen, Warnungen und Fehler des Servers | allein, fragen, aus | allein |
| `vpn_own` | Freigeben und Webadressen, nur im VPN, nur für diesen Rechner | allein, fragen, aus | allein |
| `outward` | Ins Internet öffnen | fragen, aus | fragen |
| `devices` | Geräte und Gateways | allein, fragen, aus | fragen |
| `home` | Heimnetz | allein, fragen, aus | fragen |
| `plugins` | Plugins und Smarthome | allein, fragen, aus | fragen |
| `maintenance` | Sicherungen und Updates | fragen, aus | fragen |
| `people` | Personen und Anmeldung | fragen, aus | fragen |
| `personal` | Persönliches, je Art und auf Zeit (siehe „Persönliches“) | fragen, aus | **aus** |

**„Allein“ gilt nur für das, was es beim Bestätigen gab.** Der Zugang merkt sich je Bereich die Funktionen, für die „Allein“ bestätigt wurde (`alone`, `functions.loosened`). Kommt eine dazu oder kann eine mehr als vorher (`rev`), geht der **ganze Bereich** auf „Fragen“ zurück, bis die Person „Allein“ neu bestätigt; die Seite nennt den Grund und was neu dabei ist (`added`).
`read` ist ausgenommen, es ändert nichts. `tests/mcp_web.test.js` vergleicht mit `tests/fixtures/mcp-alone.json` und schlägt bei jeder neuen Funktion in einem solchen Bereich an: Dann sind die Liste, der Satz auf der Seite und, wenn eine vorhandene mehr kann, ihr `rev` zu ändern.

„Allein“ bei `devices`, `home` und `plugins` gilt **nur** für Funktionen, die das Verzeichnis ausdrücklich gelockert hat (siehe „Stufe einer Funktion“). Einschalten braucht eine Bestätigung und zeigt vorher, was das heißt.
Die Bremse zählt auch hier (siehe „Bremse“). **Entschieden vom Nutzer:** Für `outward` gibt es kein „allein“, die Oberfläche bietet dort nur „Fragen“ und „Aus“ an (anders als im Entwurf). Öffentliches wird immer am Handy bestätigt,
auch im Zugriff auf Zeit.

Ein Zugang ist **unwirksam**, sobald eines davon nicht stimmt: eingeschaltet, kein Not-Aus, Person aktiv und Administrator, Rechner und sein Gerätetoken vorhanden, Lizenzmerkmal da.
Geprüft wird je Aufruf, bevor das Ergebnis hinausgeht noch einmal, und vor jedem Schritt. Ein abgelaufener Rechner zählt vom Ablauf an, nicht erst, wenn ihn der Aufräumer abschaltet. Nach dem Einspielen einer Sicherung sind alle Zugänge aus, offene Anfragen verworfen und jeder Zugriff auf Zeit beendet.

**Ein Zugang geht von selbst aus**, wenn sich etwas ändert, worauf er beruht. Nur die Person schaltet ihn mit einer Bestätigung wieder ein:

- die Anmeldung der Person (Passwort, 2FA, Passkeys, E-Mail-Adresse, Rolle, ein und aus), **egal durch wen und auf welchem Weg**, auch durch sie selbst;
- der Rechner: VPN-Adresse, Besitzer, WireGuard-Schlüssel, Gerätetoken oder eine aufgehobene oder ersetzte Gerätebindung (eine erste Bindung zählt nicht, sie macht nur strenger). Neue Schlüssel können heißen, dass ein anderer Rechner an derselben Adresse sitzt.

Der Zugang speichert beim Bestätigen einen Prüfwert über diese Angaben und vergleicht ihn bei jedem Aufruf, vor jedem Schritt, vor jeder Bestätigung und vor dem Zugriff auf Zeit. Dazu gehört ein Zähler (`mcp_marks`), den
Trigger der Datenbank bei jeder Änderung erhöhen und der nie zurückgeht: Auch wer etwas ändert und zurückstellt, schaltet den Zugang aus. Keine Stelle, die eine Anmeldung ändert, muss daran denken.

**Welcher Faktor zählt.** Wer Passwort und offene Sitzung hat, kann einen eigenen Passkey anlegen; nach 24 Stunden zählt er in den übrigen Bestätigungen. Für alles unter `/api/v1/mcp` (Zugang anlegen, einschalten, lockern,
Anfrage bestätigen, Zugriff auf Zeit, wieder erlauben) zählt ein Faktor erst, wenn er **7 Tage** alt ist. Jünger genügt nur, wenn er der älteste vorhandene ist und in den letzten 7 Tagen keiner entfernt wurde, also bei jemandem, der gerade erst
angefangen hat (`accesses.tooNew`, Code `factor_new` mit `from`). Alte Faktoren zu entfernen verkürzt die Frist also nicht.
Entschieden wird **je Faktor** (`reauth.begin`, Option `factor` als Funktion): Zählt hier kein Passkey, wohl aber die 2FA-App, wird nach dem Code gefragt.

`GET /mcp` nennt unter `factor`: `ready`, `method` (`passkey`, `totp` oder null; danach wird gefragt), `none`, `young` (Art, Name, `from`) und `blocked` (Art, Name). Die Oberfläche sagt damit, ab wann ein neuer Faktor hier zählt und dass bis dahin der ältere gilt; der Fehler `factor_new` sagt dasselbe als Satz (`older`).

**Neuer Passkey, neue 2FA-App:** Hat die Person einen Zugang, auch einen ausgeschalteten, erfährt sie den Zeitpunkt, ab dem der Faktor auch für Claude zählt, auf allen Geräten und per E-Mail (wenn eingerichtet).

- Wer den Faktor untergeschoben hat, sitzt an einer offenen Sitzung. Deshalb gelten alle Mitteilungen `mcp_*` **nur auf dem Gerät als gelesen, das sie selbst bestätigt**, nie durch das Portal oder ein anderes Gerät. Im Portal bleiben sie so lange ungelesen.
- Erinnerung nach 24 Stunden und am Tag, bevor der Faktor zählt (bei kürzerer Frist zur Hälfte), außerdem sofort, wenn ein Gerät der Person in dieser Zeit verschwindet (`factors.watch`, alle 30 Sekunden). Ein Faktor, von dem noch niemand
  erfahren hat, wird dabei nachgeholt.
- Die E-Mail geht an die heutige Adresse, an die beim Einrichten und an die davor, wenn sie in den 7 Tagen davor geändert wurde. Die alte Adresse wird nach 14 Tagen gelöscht. Die erste Meldung zu einem Faktor geht
  immer hinaus; danach höchstens 6 E-Mails je Person und Tag und je Faktor höchstens dreimal „Gerät verschwunden“.
- **„Das war ich nicht“** geht ohne Anmeldung, auch vom Sperrbildschirm, weil es nur wegnimmt: Es stoppt Claude überall, beendet alle Browser-Sitzungen der Person und entfernt genau diesen Faktor (`services/mcp/factors.js`). Es wirkt **einmal** je
  Faktor, bis 30 Tage nachdem er zählt. Zählt er beim Drücken schon, wird er nicht mehr entfernt, alles andere geschieht trotzdem, und eine zweite Mitteilung (`mcp_factor_stays`) sagt, was noch zu tun ist. Ist er der einzige der Person, bleibt er, damit nicht das Passwort allein genügt und niemand ausgesperrt wird; für Claude ist er dann auf Dauer gesperrt (Code `factor_blocked`), auch nach dem Einspielen einer Sicherung (erkannt an der Kennung des Passkeys oder am
  Zeitpunkt, nicht am Namen der Person).
- „Anmeldung ansehen“ führt nach der Anmeldung zum eigenen Konto. Danach das Passwort ändern.

**Mitteilung an alle Geräte der Person**, wenn ein Zugang eingeschaltet oder gelockert wird und wenn er von selbst ausgeht.

### Tabellen

| Tabelle | Felder |
|---|---|
| `mcp_accesses` | id, owner_user_id, peer_id, person_basis, computer_basis, account, enabled, areas (JSON), created_at, last_used_at, revoked_at |
| `mcp_requests` | id, undo_of (E), access_id, owner_user_id, state, stage, digest, content (Prüfwert „dieselbe Sache“), catalog_version, reason, request_key, created_at, expires_at, decided_at, decided_by, decided_name, method, via, code, started_at, ended_at |
| `mcp_request_steps` | request_id, n, function, target, effect, params, secret, before, texts, state, code, result, after, undo (E). Geheime Parameter liegen verschlüsselt und werden mit dem Ende der Anfrage gelöscht |
| `mcp_accesses` (E2) | web_domain, alone (wofür „Allein“ bestätigt wurde), brake_at, brake_from |
| `mcp_web` (E2) | access_id, route_id, domain, target_ip, port, https, internet, login, listed, created_at, ends_at, closed_at, ref, sum (wie Claude sie hinterließ) |
| `routes` (E2) | claude_ref, claude_from, claude_until |
| `mcp_actions` (E2) | access_id, user_id, at, kind: für die Bremse, 24 Stunden |
| dazu später | `idle_minutes` (G) am Zugang |
| `mcp_marks` | kind (`user`, `peer`), ref, rev, factor_lost_at, old_email, email_changed_at. Trigger schreiben hier. Baut eine spätere Migration `users`, `peers`, `api_tokens` oder `admin_passkeys` neu auf, muss sie die Trigger wieder anlegen (Test) |
| `mcp_factors` | user_id, factor, since, counts_at, mail, devices, told_at, reminded, pressed_at, blocked |
| `mcp_tokens` (D) | hash, access_id, peer_ip, expires_at |
| `mcp_reads` (D) | access_id, Stunde, function, Anzahl, erste Zeit in der Stunde (kein Inhalt) |
| `mcp_agents` (D) | peer_id, seen_at: Rechner, deren Agent Claude Code kennt |
| `mcp_grants` (G) | id, access_id, user_id, kind (`full` oder eine Art), minutes, started_at, ends_at, ended_at, reason, told_at, backup, backup_at |
| `mcp_requests` (G) | minutes (wie lange die Person erlaubt), grant_id (lief im Zugriff auf Zeit) |
| `mcp_freed_names` (G) | name, at: Namen von Webadressen, die frei geworden sind |
| `mcp_device_since` (G) | peer_id, since: seit wann ein Gerät bei seiner Person und an seiner Adresse ist |

Sie stehen in keiner Sicherung und werden aus der Kopie der Datenbank vor einer Migration entfernt. Wird der Rechner oder die Person gelöscht, bleibt die Zeile ohne Bezug und wirkt nicht mehr.
Das Gerätetoken steht nicht darin: In D zählt, dass das Token des Aufrufs zu genau diesem Rechner gehört.

Freigaben (`publish`) benutzen dieselben Zugänge und Anfragen.

## Stufe einer Funktion (Teil B und C)

Das Verzeichnis hat je Funktion einen Eintrag:

```
{ id, method, route, area, effect, params, secretIn, secretOut, before, undo, always, why, title, lines }
```

`effect`: `read`, `vpn_own`, `change`, `outward`, `hard` (schwer umkehrbar), `identity`, `personal`. Das Ergebnis der Prüfung ist `alone`, `ask` oder `refuse`. Jede Regel kann nur strenger machen:

1. Das Modell nennt **Kennung und Parameter**, nie einen Pfad. Der Server baut den Pfad und kodiert jeden Teil.
2. Gesperrte Funktion → `refuse`.
3. Kein Eintrag → **nicht aufrufbar**, auch mit Bestätigung nicht: Es gäbe weder Parameter noch einen Text, den man bestätigen könnte. Der CI-Test hält das Verzeichnis vollständig. Eine Plugin-Funktion ohne Beschreibung nennt `gc_find` als fehlend.
   `unknown` ist ein Eintrag, dessen Wirkung sich im Einzelfall nicht bestimmen lässt → `ask`.
4. Unbekanntes Feld in den Parametern → Fehler.
5. Eintrag → feste Wirkung, dann `effectOf(params, before)`: verglichen wird der Zustand vorher und **nachher**, nicht nur das gesendete Feld (eine Route wird öffentlich, das Ziel einer öffentlichen
   Route ändert sich, die Anmeldung davor fällt weg, eine Zugriffsliste wird leer). In die Rechnung gehören auch Vorgaben der Domain, der Host, weitere Namen und Zugriffslisten. Wirft sie einen Fehler → `ask`.
6. Bereich `aus` → `refuse`.
7. **Jede ändernde Funktion ist `always`, bis der Eintrag sie mit `always: false` und einem Satz in `why` lockert.** Der CI-Test verlangt diesen Satz. `always` heißt: `ask`, auch im Zugriff auf Zeit, außer `plan()` gibt den einzelnen Fall mit `timed` frei.
   Gelockert werden sollen alltägliche Änderungen an Routen, Geräten und Heimnetz, damit der Zugriff auf Zeit dafür taugt.
8. `unknown`, `identity` und `personal` sind immer `ask` und lassen sich nicht lockern.
9. Gelockert: **„Allein“ eines Bereichs gilt nur für die Wirkung, die zu ihm gehört**: `read` für `read`, `vpn_own` für `vpn_own`, `devices`, `home` und `plugins` für `change`. Jede andere Wirkung ist `ask`, auch `hard` und `outward`.
   Führt eine Webadresse zu einem anderen Rechner, ist sie `change` und fragt, egal wie `vpn_own` steht. Der Zugriff auf Zeit macht bei `change` und `vpn_own` aus diesem `ask` ein `alone`, nie bei `outward`, `hard` und Löschen.
10. Mehrere Schritte: Die strengste Stufe gilt für alle, `refuse` bei einem heißt `refuse` für alle.

### Immer fragen, nie lockern

- **Personen:** Konten, Rollen, Gruppen, Einladungen, Verzeichnisdienst (`/directories`), API-Schlüssel, Gerätecodes; gleich behandelt: Kopplungscode, Zugangsdaten, Einrichtungspaket und Schlüssel eines Gateways.
- **Weg nach außen, der bleibt:** Webhooks (zugleich `outward`), Sicherungs- und Speicherziele, Cloud-Konten, Freigabe-Links.
- **Mitteilungen und Post:** SMTP und jeder andere Weg, auf dem GateControl Menschen erreicht, `/settings/alerts`, `/notify/send`. Wer den Mailserver stellt, liest die Anmeldecodes der Webadressen.
- **Sicherungen und Spuren:** einspielen, herunterladen, automatische Sicherung, Aufbewahrungsfristen, Protokolle löschen.
- **Schutz:** Sicherheitseinstellungen, Kontosperre, Gerätebindung, IP-Sperre samt Ausnahmen, Routenschutz, WAF, Client-Richtlinien.
- **Namen und Zertifikate des Servers:** DNS, VPN-Namen und ihr Zertifikat, Domains, Server-Adresse, TLS; Gerätenamen und Heimnetz-Einträge, die dem Verwaltungsnamen gleichen.
- **Plugins:** installieren, aktualisieren, einschalten, Rechte (auch auf Gateways), Ziele, Richtlinie, öffentliche Links, unsignierte erlauben. Dazu die Lizenz.
- **Fernzugriff verwalten:** Rechner, Rechte und Freigaben für Bildschirm, RDP, SSH, Terminal und Dateien.
- **Netz und Haus:** VPN, Firewall, Notleitung, Adressvergabe, Update des Servers, Türen, Alarm und alles, wobei der Weg zur Bestätigung selbst abreißen kann.
- **Der Rechner selbst:** VPN-Adresse und Besitzer eines Geräts.
- **Zugang von Geräten:** gesperrte oder abgelaufene Geräte wieder einschalten, Ablauf verlängern, Zugriffslisten, Zugriffszeiten, Gerätegruppen; Egress-Routen.
- **Kinder und Haushalt:** DNS-Profile, Zeiten, „Internet pausieren“, Haushaltsgeräte.
- **Geräte im Haus, die Schaden anrichten können:** Heizung, Herd, Steckdosen mit Last.

Die Lockerung (`why`) vergibt nur GateControl. Ein Plugin kann seine eigenen Funktionen nicht lockern, nur verschärfen.

### Gesperrt

Vor jeder Stufe `refuse`. Die Sperre steht im Verteiler **und** in den Handlern (`personId`).

- Alles unter `/api/v1/mcp`.
- **Die Person, der der Zugang gehört**, nach betroffener Person, nicht nach Pfad: ihre Anmeldung (Passwort, 2FA, Passkeys, E-Mail-Adresse, Rolle, ein und aus, Löschen), ihre Sitzungen und neue Geräte auf ihren Namen. An **ihren vorhandenen Geräten**
  gesperrt sind Zugang, Schlüssel, Ausschalten, Löschen und Besitzer; Name, Beschreibung und übrige Einstellungen fragen immer. Sonst bliebe in einem Haushalt mit einer Person fast nichts zu verwalten.
  Dazu gehört „Rechner verbinden“ (`/linux-pairing`): Ansehen, Bestätigen und Ablehnen macht nur die Person selbst.
  Das gilt für `/profile`, `/me`, `/settings/profile|password` ebenso wie für `/users/:id/…`, Gerätecodes und Schlüssel mit ihr als Ziel. Trifft eine Funktion mehrere Personen, genügt es, dass sie darunter ist.
- **Sitzungen auf anderen Rechnern:** Bildschirm, RDP, VNC, Kiosk, Terminal, Dateisitzungen (`services/remote/files`), SSH zu Gateways samt Schlüssel, Einschalten und Einrichten, Aufzeichnungen ansehen. Ebenso jede Funktion eines Plugins, die
  so etwas öffnet. In so einer Sitzung könnte ein angemeldeter Browser stehen.
- **Der eingebaute KI-Assistent ganz** (`/assistant`): auch fragen, Karten und Aufträge anlegen. Sonst schriebe Claude Pläne auf eine zweite Freigabeseite.
- Einstellungen und Regeln der Mitteilungszentrale (`/notify/settings`, `/notify/rules`). Meldungen dieses Zugangs werden außerdem **unabhängig von allen Regeln** zugestellt.

### Nur im VPN, für diesen Rechner (`vpn_own`)

Allein geht das nur, wenn **alles** stimmt, sonst ist es `change` oder `outward`:

- Ziel ist die VPN-Adresse genau dieses Rechners, und es wird aus dem Internet nicht erreichbar.
- Der Name liegt unter der Domain, die die Person beim Zugang festgelegt hat (`web_domain`, zum Beispiel `*.werkstatt.example.com`). Ohne Festlegung fragt jede Webadresse. Namen, die es gibt oder die GateControl braucht, sind ausgeschlossen.
  Die Domain darf nicht der Verwaltungsname sein, nicht darüber und nicht darunter liegen.
- Höchstens 10 Webadressen gleichzeitig und 10 neue am Tag. Ohne Platzhalter-Zertifikat außerdem höchstens 20 neue in 7 Tagen und derselbe Name höchstens zweimal: Let's Encrypt erlaubt 50 je Domain und Woche, und die
  eigenen neuen Adressen der Person brauchen Platz. Gelöschte zählen mit. Für öffentliche Domains stellt der Webserver je Name ein Zertifikat aus, der Name steht danach dauerhaft in öffentlichen Listen. Das sagt GateControl beim Festlegen der
  Domain; bestätigt wird es dort, nicht je Adresse. Deckt ein Platzhalter-Zertifikat die Domain ab, entfällt beides.
- Nur Felder einer Positivliste: Name, Port, http oder https, Beschreibung, Ende. Nicht: Spiegeln, weitere Ziele oder Pfade, Kopfzeilen, Freigabe-Links, Gestaltung der Anmeldeseite.

Solche Adressen tragen „Claude Code (Rechner)“ in der Beschreibung.

- **Ende:** im Internet von selbst nach 24 Stunden, höchstens nach 7 Tagen; im VPN nur, wenn Claude eines nennt. Die Zeit zählt ab dem Anlegen, also nach der Bestätigung. Der Server schließt höchstens 30 Sekunden zu spät (`web.sweep`), **auch wenn Claude gestoppt, der Zugang aus oder entfernt ist oder die Lizenz fehlt**. Was endete, während er aus war, schließt er beim Start.
  Die Adresse wird aufgeschrieben, **bevor** sie entsteht. So hat sie auch dann ein Ende, wenn der Server dabei ausfällt oder die Antwort ausbleibt. Nimmt der Webserver das Schließen nicht an, versucht er es jede Runde neu.
- Sie schließen sich auch, wenn der Rechner entfernt wird oder eine andere VPN-Adresse bekommt.
- **Gekennzeichnet an der Route selbst** (`routes.claude_ref`, `claude_from`, `claude_until`), gesetzt nur vom Server und schon beim Anlegen der Zeile. Welche Adresse gemeint ist, sagt allein diese Kennung, nicht Nummer, Name oder Ziel. So reist das Ende mit jeder Sicherung und mit der Kopie vor einer Migration, auch auf einen anderen Server.
  Der Webserver bekommt eine Adresse nach ihrem Ende nicht mehr (`caddyConfig.js`), auch bevor sie entfernt ist. Nach dem Einspielen ist eine gekennzeichnete Adresse ohne Ende nie im Internet offen, sie steht dann auf „nur im VPN“. Steht in Beginn oder Ende keine ganze Zahl, ist sie abgelaufen.
- **Ändert die Person die Adresse**, fragt Claude vor dem Schließen immer und die Seite sagt es (`changed_by_person`); zurücknehmen lässt sich das Schließen dann nicht. Verglichen wird alles, was sich an ihr einstellen lässt; was sich nicht sagen lässt, gilt als geändert. Das Ende gilt weiter: „Weiterleitung bearbeiten“ zeigt es, und **„Behalten“** hebt es auf (`POST /routes/:id/keep`, nur für Menschen, für Claude gesperrt). Danach gehört die Adresse der Person und Claude kommt nicht mehr heran. Solange Claude sie noch einrichtet oder sie schon weg muss, antwortet der Weg mit 409 (`claude_busy`). Eine ältere Sicherung bringt das alte Ende zurück.
- Liegt der Beginn mehr als 10 Minuten in der Zukunft, war die Uhr falsch: Eine Adresse mit Ende wird dann geschlossen.
- **Nicht zu** den Ports 22, 3389 und 5900 (Fernzugriff auf den Rechner, vom Agenten verwaltet) und nicht zum WireGuard-Port (`reserved`). Der Agent selbst hat keinen Port im VPN.
- Anfragen an das Programm kommen von der VPN-Adresse des Servers, nicht von der des Besuchers. Ein Programm, das Zugriffe aus dem VPN für vertrauenswürdig hält, vertraut damit jedem, der die Adresse öffnen kann.
- **Wird der Zugang entfernt**, bleiben seine offenen Adressen (mit Ende bis dahin). Der Dialog nennt sie und bietet „Mit schließen“ (`DELETE /accesses/:id?addresses=close` → `left`: was noch nicht zu ist; jede Runde versucht es weiter).
- **Im Internet** fragt es immer. Vorher wird geprüft, ob der Name hierher führt. „Lieber mit Anmeldung davor“ (Code per E-Mail an die Person) ersetzt die Anfrage durch eine eigene; Claude erfährt es unter der alten Nummer. Die Adresse bleibt zu, bis die Anmeldung nachweislich davor steht (derselbe Weg wie bei den Plänen des Assistenten), sonst wird sie wieder entfernt. Gelingt auch das nicht, ist sie sofort abgelaufen: Der Webserver bekommt sie nicht mehr, jede Runde versucht das Entfernen neu, und die Person bekommt „Bitte nachsehen“ (`not_closed`).
  Die alte Anfrage weicht erst, wenn die neue vorbereitet ist. Während eine Adresse auf Namen und Zertifikat wartet, laufen andere Anfragen weiter; gesperrt ist nur ihre eigene Stelle (`slow`).
- Allein schließen darf Claude nur eigene Adressen.

**Namen:** Ohne Frage nur ein oder zwei schlichte Wörter unter der Domain, die die Person für Claude festgelegt hat (`web.plain`), denn ein Name mit eigenem Zertifikat steht für immer in öffentlichen Listen. Hieß in den letzten 30 Tagen eine andere Adresse so (`mcp_freed_names`, Trigger), wird gefragt; eigene frühere Namen von Claude zählen nicht.

### Lesen

- Antworten werden Feld für Feld gebaut, nie durchgereicht.
- Zugriffsprotokolle **ohne Abfrageteil** (alles ab `?`). Was wie ein Einmal-Link aussieht (lange zufällige Teile eines Pfads), wird gekürzt.
- **Nicht zu viel auf einmal** (`slots.js`): Zwei Abfragen je Zugang und vier insgesamt arbeiten gleichzeitig, weitere bekommen nach 5 Sekunden `busy`. Der Platz wird erst frei, wenn der Endpunkt wirklich fertig ist, nicht wenn niemand mehr wartet, spätestens nach 3 Minuten. `busy` zählt nicht als Abfrage. Das Lesen großer Protokolle gibt nach 8 ms
  allen anderen die Gelegenheit, dranzukommen, auch wenn ein Administrator im Browser fragt.
- Eine **Lesebremse**: 600 Abfragen je Stunde und Zugang, jeder Teil einer Antwort zählt. Darüber `too_many_reads` bis zum Ende der Stunde und ein Eintrag im Protokoll. Sie stört keine Arbeit, begrenzt aber das Abziehen von Netzdaten.
- **`personal`** ist, was jemand getan hat und wann oder wo jemand war: Aktivitätsprotokoll, Zugriffe auf Webadressen auch über die Web-Firewall, Anmeldungen und Sperren, Geräte im Heimnetz, DNS-Anfragen, Datenverkehr im Verlauf und je Gerät,
  Standorte, Mitteilungen und ihre Empfänger, gesperrte Adressen, Nutzung der KI, Diagnosepakete, Kamerabilder, E-Mails, Chats, Tresor. Dazu **Rohtext fremder Programme**: Protokolle der Plugins, Ausgabe eines gescheiterten Gateway-Updates.
  Was davon auf Zeit zu sehen ist und wie es zugeschnitten ist, steht unter „Persönliches“. **Protokolle von Plugins**, auf dem Server und auf Gateways, zeigen ihren Text nur bei
  denen auf der festen Liste `LOG_OPEN` (`catalog/fields.js`), deren Quelltext dafür durchgesehen ist. Durchgesehen und trotzdem zu (`LOG_TELLS`): Tür, Fernzugriff, Fahrzeuge, Smarthome, Synology, denn dort sagt schon die Art der Zeile, dass jemand kam, ging, fuhr, half oder etwas ausgelöst hat; jedes andere, auch jedes neue, nur Zeit und Stufe (`text_of_plugin`).
- **`read`** ist, was es gibt, wie es eingestellt ist und ob es geht. Bei gewöhnlichen VPN-Geräten steht dort nur online ja oder nein, Zeitpunkte und Mengen nur bei Gateways. **Prüfstein und Test:** Meldet sich jemand an, ruft etwas auf, kommt nach Hause
  oder benutzt sein Gerät, ändert sich keine einzige `read`-Antwort, auch keine Zahl und kein Name eines verborgenen Feldes. Das ist auch der Grund, warum `read` keine Zähler über Persönliches kennt: Mit `from` und `to` ließe sich daraus ein Zeitpunkt lesen.
- Protokolle mit `read` sind nur **Warnungen und Fehler** des Server-Protokolls und von den Plugins nur, dass, wann und mit welchem bekannten Fehler etwas war, nicht der Text. Zeilen, die von einer Person erzählen (Konto, Token, Adresse, Gerät außer Gateways), fehlen ganz,
  auch in den Zahlen (`people=0`, `src/services/logPeople.js`). Aus dem Rest werden Adressen (IP, MAC, E-Mail) herausgenommen. Ein **Name, der im Satz selbst steht, bleibt** stehen; den erkennt kein Filter. Die Seiten des Administrators zeigen weiter alles.
- **Kein Orakel:** Kein Parameter sucht in Rohdaten. Wer fragen darf „gibt es einen Eintrag mit …?“, liest auch, was die Antwort verbirgt. Ein Parameter hat deshalb eine feste Form (Zahl, Zeit, Zeiger, Wort, Auswahl) und sortiert nur nach etwas, das die
  Antwort zeigt. `q` gibt es bei wenigen Funktionen (`find`): Es durchsucht die **fertig gefilterte** Antwort dieser einen Seite. Ein Eintrag lässt sich nicht über seine Kennung oder seinen Schlüssel holen, beide hängen am Rohtext.
- **Freitext** (`cleaner.js`): Namen mit geheimem Teil samt Wert (`smtp_password=`, `"accessToken":`, `token X`, `--token X`), `Authorization` und `Cookie` bis zum Zeilenende, Anmeldung in Adressen, alles hinter `?`, bekannte Schlüsselformen, Codes in Gruppen,
  lange Zufallswerte; dazu Steuer-, Richtungs- und unsichtbare Zeichen. **Das ist ein Netz mit Löchern:** Ein Passwort, das ein gewöhnliches Wort in einem gewöhnlichen Satz ist, kommt durch. Was nicht hinausdarf, wird im Verzeichnis nicht benannt.
- **Server-Protokoll nur mit benannten Feldern** (`FIELDS` in `reads/operation.js`). Alle anderen stehen als „vorhanden, nicht gezeigt“ in `hidden`, nur mit Namen.
- **Kennungen haben eine feste Form:** eine Zahl, bei Plugins ein Name, der nicht das Wort eines Nachbar-Endpunkts ist (`history`, `updates`).
- **Lesen schreibt nichts.** `GET /settings/backup/ssh-key` legt beim ersten Mal ein Schlüsselpaar an und ist deshalb keine lesende Funktion.

**Wer gerade im VPN ist** (`presence.js`): Ohne Erlaubnis nur für eigene Geräte, Gateways und Geräte ohne Person. Bei Geräten anderer steht `not shown`, ebenso bei Webadressen, die zu so einem Gerät führen (antwortet sie, ist es da), in den Zahlen und Störungen fehlen sie. `routes.check` lehnt dort ab (`not_shown`).
Prüfstein und Test: Kommt das Gerät einer anderen Person, ändert sich keine `read`-Antwort. Im Server-Protokoll fehlen dafür Zeilen, die eine Adresse zum Gerät einer Person nennen, jede Meldung der Sicherung „Circuit breaker“ und Meldungen, die schon durch ihren Wortlaut sagen, dass gerade jemand da war (`SAID` in `logPeople.js`).

### Geräte und Gateways (F1)

| Funktion | Allein möglich | Rückweg |
|---|---|---|
| `peers.rename`, `peers.tag`, `gateways.locate` | ja, nicht an Geräten der Person | alte Werte |
| `gateways.check`, `gateways.self_test` | ja | keiner nötig, sie ändern nichts |
| `peers.hostname` (Name im VPN) | nein: Ein Name kann auf ein anderes Gerät zeigen als bisher | alter Name; danach gilt er als von Hand gesetzt |
| `peers.switch` | nein | umgekehrt |
| `locations.create`, `locations.change` | nein | löschen, alte Angaben |
| `locations.delete` | nein, schwer umkehrbar | nur, wenn kein Gateway dort stand |

`peers.switch` ist gesperrt (`refused`) für Geräte der Person, der der Zugang gehört, und für den Rechner, auf dem Claude arbeitet. Bestätigen lässt es sich auch nicht von dem Gerät selbst oder über das Gateway, das ausgeschaltet werden soll (`own_device`).

- **Aus:** Besitzer oder „Keiner Person zugeordnet“, die Zahl der Weiterleitungen dahinter (auch über einen Verbund, als eines von mehreren Zielen oder als Kopie), jeder Verbund. Bei einem Gateway sagt die Seite, ob die Person oder Claudes Rechner im selben Heimnetz steht: gleiche Adresse im Internet, bei IPv6 die ersten 64 Bit. Private Adressen und IPv4 gegen IPv6 lassen sich nicht vergleichen, dann steht da, dass es sich nicht feststellen lässt.
  Kommt die Person am VPN vorbei und hat das Gerät dieselbe Internetadresse, sagt die Seite „Das könnte das Gerät sein, das du gerade benutzt“ (`maybe_this_device`).
- **Ein:** seit wann und warum es aus ist: von wem ausgeschaltet, Zeit abgelaufen, Besitzer gesperrt, Lizenz, sonst „Grund unbekannt“. Hat es seit dem letzten Ausschalten jemand eingeschaltet, ist der Grund ebenfalls unbekannt. Das Aktivitätsprotokoll nennt dafür die Person (`userId`); ältere Einträge kennen sie nicht.
- **Name im VPN:** Hieß in den letzten 7 Tagen ein anderes Gerät so, steht es da. `wpad` und `isatap` sind überall gesperrt, weil Browser und Windows sie von selbst suchen; weitere Namen von Diensten sind es für Claude (`reserved`).
- **Tags** gehen beim Zurücknehmen genau so zurück, wie sie dastanden. Geht das nicht, lehnt GateControl schon vorher ab (`no_way_back`).
- **Prüfen** geht je Gateway höchstens alle 30 Sekunden, der **Selbsttest** alle 10 Minuten (`too_soon`), egal wie viele Zugänge fragen.
- **Prüfwert:** `place.deviceSum`, die ganze Zeile des Geräts, sein Teil als Gateway, seine Regeln und Verbünde, ohne Messwerte. Jede Funktion, die ein Gerät nennt, benutzt ihn.

Noch nicht aufrufbar bleiben hier: die Einstellungen der Suche im Heimnetz, Support-Pakete anfordern, die Tag-Liste selbst.

### Heimnetz (F4)

| Funktion | Allein möglich | Rückweg |
|---|---|---|
| `home.rename_device` | ja; fragt bei Geräten, die neu oder „Im Blick“ sind, einer Person gehören oder an den Gateways eines Heimnetzes verschieden eingetragen sind, und wenn schon etwas im Heimnetz oder im VPN so heißt | alter Name; keiner, wenn die Einträge verschieden waren |
| `home.rename_sensor` (nur übernommene Sensoren) | ja; fragt, wenn im Heimnetz schon etwas so heißt | alter Name |
| `home.scan`, `home.find_printers`, `home.map_zigbee`, `home.radio_check`, `home.measure_wifi`, `home.channel_advice`, `home.channel_job`, `home.radio_firmware` | ja | keiner nötig, sie ändern nichts |
| `home.speedtest`, `home.test_uplink`, `home.search_lamps`, `home.blink_lamp`, `home.reconnect_zigbee`, `home.check_domain` | nein | keiner nötig |
| `home.switch` (Netzwerk-Wächter, offene Ports prüfen, Internetqualität, Drucken & Scannen), `home.set_cache` | nein | alte Werte |
| `home.forget_device`, `home.forget_sensor`, `home.clear_cache`, `home.open_for_alexa`, `home.connect_smarthome`, `home.alarm_seen` | nein, schwer umkehrbar | keiner |

- **Suchen und Messen antwortet mit „gestartet“ oder mit Zahlen.** Wer zu Hause ist, steht weiter nur in `home.devices`, und das ist `personal`. Kein Aufruf nimmt ein Ziel an, außer der Domain und der Lampe; diese beiden fragen.
- **Pausen** gelten je Gateway und Funktion, egal wie viele Zugänge fragen (`too_soon`): Funkkarte, Geschwindigkeitstest und Notleitung 10 Minuten, die anderen 5 bis 60 Sekunden.
- **Vorher geprüft:** Gateway an, Funktion eingeschaltet (`switched_off_there`), vom Gateway beherrscht (`gateway_too_old`), Smart Home vorhanden (`smart_home_not_there`). Für etwas, das nicht gehen kann, wird niemand gefragt.
- **`home.open_for_alexa` und `home.connect_smarthome`** öffnen den Zigbee-Dienst 60 Sekunden lang für jede App im Heimnetz und im VPN. Sie fragen immer, auch im Zugriff auf Zeit. Steht irgendein Weg zu Phoscon im Internet, lehnen sie ab (`reachable_from_internet`): Er muss erst auf „nur VPN“. Was ein Weg ist, entscheiden Zieladresse und Port, egal über welches Gateway und ob als Ziel, weiteres Ziel, Kopie, Pfad oder Portbereich (`changes/phoscon.js`). Ein Name mit diesem Port gilt als möglicher Weg, außer das Gateway steht nachweislich in einem anderen Haus; ebenso dieselbe Adresse hinter einem Gateway, von dem nicht feststeht, ob es im selben Haus steht. Springt ein anderes Gateway ein, zählt auch das ursprüngliche (`original_peer_id`). Die Ablehnung nennt die Routen, wenn der Zugang Adressen nachsehen darf. Ist es nur möglich, heißt sie `may_lead_to_phoscon` und rät nicht, etwas zu schließen, sondern bei einem Namen die IP-Adresse einzutragen.
  Hat das Gateway mehrere Adressen im Heimnetz (LAN und WLAN zugleich), zählen alle, die es meldet (`lan_addresses`). **Grenze:** Ein älteres Gateway meldet nur eine; ein Weg über die andere wird dann nicht erkannt. Alle diese Routen zählen mit Anmeldung und Schaltern zum Prüfwert. Mit zigbee2mqtt gehen sie nicht (`not_deconz`).
- **Gescheitert oder unklar:** Antwortet das Gateway nicht, ist der Schritt `failed`, und die Pause gilt nicht. Nur was dabei schon etwas getan haben kann (die beiden oben, neu verbinden, Zwischenspeicher leeren), endet mit „Bitte nachsehen“ (`unseen`). Verglichen wird nur die Stelle, nicht ob sich der Schritt gerade noch einmal vorlegen ließe.
- **Zeitgrenze:** `patience` je Funktion, immer länger als der Aufruf dahinter (WLAN messen und Funk prüfen 45 s, Smart Home 150 s, sonst 30 s).
- **Was nur gespeichert ist:** Ist das Gateway offline, sagen es Seite, Antwort (`arrived: false`) und Protokoll. Bleibt bei Smart Home noch etwas von Hand zu tun, steht im Protokoll nicht „verbunden“ (`outcome`).
- **Namen:** Hat Claude ein Gerät oder einen Sensor umbenannt, steht eine Woche lang der frühere Name daneben. Gleicht der neue Name einem Gerät im VPN, hält der Fernzugriff beide für dasselbe (`remote/candidates.js`); deshalb fragt Claude dann. Umgekehrt genauso: `peers.rename` und `peers.hostname` prüfen die Namen in den Heimnetzen. Bewusst in Kauf genommen: Daran, ob `peers.rename` fragt, erkennt Claude auch ohne „persönlich“, dass zu Hause ein Gerät genau so heißt. Bekommen in einer Anfrage zwei Geräte denselben Namen, läuft der erste Schritt, und der zweite endet mit `changed`, denn erst dann steht die Gleichheit fest.
- **Vergessen** nennt das Profil des Werbefilters und die laufende Internetpause, die für das Gerät wegfallen, auch wenn sie nur über seine Person gelten. Beides gehört zum Prüfwert.
- **Mehrere Gateways, ein Heimnetz:** Umbenennen und Vergessen gelten für alle Einträge des Geräts, und alle gehören zum Prüfwert. Sind sie verschieden, zeigt die Seite jeden.
- **Noch nicht verfügbar** sind `home.rename_device`, `home.forget_device` und `home.alarm_seen`, solange sich das Recht „persönlich“ nicht einschalten lässt (`right`). `gc_find` und `gc_describe` zeigen `not_available_yet`, und jeder Aufruf antwortet gleich, ob es das Gerät oder den Alarm gibt oder nicht. `home.rename_sensor` fragt bis dahin immer (`aloneWith`). Beides steht nicht in der Liste, die jemand mit „Allein“ bestätigt: Kommt das Recht dazu, fragt Claude neu.
- **Nie über Claude:** Schlüssel verschlüsselter Sensoren. Sensoren übernehmen, Besitzer und Anwesenheit eines Geräts, einzelne Arten im Zwischenspeicher und alle anderen Schalter eines Gateways bleiben in `pending.json`.
- `PUT …/wlan/devices/:mac/name` ändert denselben Namen wie `home.rename_device` und steht deshalb unter `covered`.

### Zigbee (F5c)

Alles fragt immer, auch wenn „Heimnetz“ auf „Allein“ steht, und auch bei Zugriff auf Zeit (`always`, `effect: 'hard'`). Der Cloud-Zugang hat diese Funktionen nicht.

| Funktion | Geht mit | Rückweg |
|---|---|---|
| `home.pair_zigbee` öffnet das Netz 3 Minuten | deCONZ, zigbee2mqtt | keiner nötig, es schließt sich von selbst |
| `home.remove_zigbee` | nur zigbee2mqtt (`only_zigbee2mqtt`) | keiner: neu anlernen |
| `home.plan_channel` (11, 15, 20, 25), immer in der nächsten Nacht um 03:00 | nur deCONZ (`only_deconz`) | `home.cancel_channel`, bis 03:00 |
| `home.cancel_channel` | deCONZ | keiner |

- **„Sofort“ gibt es für Claude nicht**, auch nicht als Parameter.
- **Vorher geprüft:** Gateway an, online, neu genug, Zigbee läuft, kein anderer Wechsel geplant (`planned_already`), Hausalarm aus (`alarm_armed`), kein Firmware-Update. Sonst wird niemand gefragt.
- **Die gezeigte Nacht gilt:** Der Endpunkt bekommt sie mit (`nightOf`). Ist inzwischen eine andere die nächste oder ein Wechsel geplant, lehnt er ab (`night_over`, `planned`).
- **Melder** in der Rückfrage erkennt GateControl am Namen oder am Modell. Heißt einer anders, fehlt er dort; der Hinweis auf Rauch- und Wassermelder steht deshalb immer da. Claude bekommt diese Liste nicht.
- **„Alles stoppen“** gilt auch für einen Wechsel, den Claude geplant hat. Ebenso verfällt er, wenn der Zugang bis dahin abgeschaltet oder entfernt ist oder aus einem anderen Grund ruht (`claude_off`). Was um 03:00 geprüft wird, steht in feature-zigbee-diagnose.md.
- **Von Hand bleiben:** Firmware, Zurücksetzen per Touchlink, Thread.
- **Namen:** Wie jemand ein Zigbee-Gerät, eine Lampe oder einen Bluetooth-Sensor genannt hat, sieht Claude nur, solange die Person „Geräte im Heimnetz“ erlaubt (`called` in `reads/network.js`, für `home.radio`, `home.zigbee_map` und `home.touchlink`). Sonst stehen dort Art, Modell und die Adresse (`ieee`, `mac`), mit der Claude auf ein Gerät zeigt. Die Rückfrage nennt der Person immer den Namen.

### Werbefilter und Haushalt (F5a)

Alles fragt immer, auch im Vollzugriff.

| Funktion | Rückweg |
|---|---|
| `home.dns_switch`, `home.backup_line` (beide auf Probe, `docs/feature-net-trial.md`) | alte Werte |
| `home.dns_exceptions`, `home.dns_standard` | alte Werte |
| `home.dns_page` (eine Seite eine Stunde, nur im VPN) | `home.dns_page_end`, solange die Stunde läuft |
| `home.dns_settings` (Quad9 oder Cloudflare, Rückfall, Aufzeichnen, VPN-Namen) | alte Werte; keiner, wenn vorher ein eigener DNS-Server eingetragen war |
| `home.profile_add`, `home.profile_change` | löschen, alte Werte |
| `home.profile_delete` | keiner |
| `home.tv_rule` | alter Wert; keiner, wenn dabei Fernseher umgestellt werden |
| `home.tv_to_household`, `home.tv_sign_out` | keiner |

- **Lockern wird ausgeschrieben.** Die Seite vergleicht alte und neue Regeln Minute für Minute (`times.js`) und nennt, was danach frei ist. Wechselt ein Gerät dabei das Profil, wird für jedes Gerät verglichen, was vorher galt und was danach gilt, nach derselben Regel wie am Gateway (`homeDns.assignment`): Gerät vor Person, das erste Profil zählt. Das gilt auch beim Löschen eines Profils.
- **Zeiten** schreibt Claude als Text (`mon-fri 20:00-07:00 all`), die Person liest sie in ihrer Sprache. Eine Zeit mit eigenen Ausnahmen behält sie, solange sie gleich bleibt; fällt sie weg, gibt es keinen Rückweg. Werden ihre Ausnahmen frei, weil eine andere Zeit wegfällt, stehen sie mit Uhrzeit da.
- **Eine Seite eine Stunde** (`home.dns_page`, `docs/feature-vpn-dns-filter.md`) geht nur für ein VPN-Gerät der Person selbst. Fremde Geräte, Geräte eines Kindes und unbekannte Nummern bekommen dieselbe Antwort. Gefährliche Seiten und Seiten auf „Immer gesperrt“ werden gar nicht erst vorgelegt, der Endpunkt lehnt sie noch einmal ab; gefragt wird immer. Die Seite nennt die Dauer, nie eine Uhrzeit. Den Namen der Seite liest nur die Person selbst; andere Administratoren sehen „eine Seite“ und das Gerät und können ablehnen. Was zuletzt gesperrt wurde und die Fragen von Kindern gehören dem Plugin und der Person: Claude sieht und beantwortet sie nicht.
- **Ausnahmen** gelten im Filter vor Pausen und Zeiten. Das steht dabei.
- **Ein Heimnetz ist eine Stelle**, egal welches Gateway genannt wird. Sind seine Gateways in irgendetwas verschieden eingestellt, wird jede Änderung abgelehnt (`home_differs`), auch wenn es erst nach der Frage dazu kommt: Speichern schreibt immer die ganze Einstellung auf alle. Waren sie schon einmal gleich, gleichen sie sich innerhalb weniger Minuten selbst an. Sonst muss die Person erst wählen, welcher Filter gilt (`home_choice`, `docs/feature-home-choice.md`); das kann Claude nicht. Ist eines der Gateways offline, sagt es die Seite. Folgen VPN-Geräte dem Profil, auch das, ebenso beim Standardprofil.
- **Ausschalten** nennt Profile und laufende Internetpausen, die nicht mehr wirken, und dass ein Router, der noch auf das Gateway zeigt, danach keine Namen mehr auflöst. Zu GateControl selbst sperrt der Filter den Weg nie (`alwaysAllow`).
- **Fernseher:** Die Seite nennt, was für das Gerät selbst freigegeben ist (bleibt, für alle davor), welche Adressen mit der Person wegfallen und was der Filter im VPN danach weniger sperrt.
- **Gleiche Antworten:** Ohne „persönlich“ sagt Claude Code niemand vorab, dass es schon so eingestellt ist; die Person wird gefragt und sieht es. Ohne „Nachsehen“ sind die Funktionen für Fernseher zu (`refused`).
- **Profile** brauchen die laufende Art `home` (siehe „Persönliches“). **`home.tv_sign_out`** ist beschrieben, aber zu (`closed`): Schon die Antwort „da ist niemand angemeldet“ sagt, wer gerade zu Hause ist, und das erlaubt keine Art.
- **Nur in GateControl selbst:** ein eigener DNS-Server (er sähe jede Abfrage und könnte sie umleiten) und einen Fernseher einer Person geben. Fernseher und Anmeldungen der Person selbst fasst Claude nicht an (`own_device`, `refused`).

### Adressen, Ausfallschutz und WLAN-Wächter (F5b)

Alles fragt immer, auch im Vollzugriff. Ein- und Ausschalten der Adressvergabe und des Haus-Failovers stehen allein in ihrer Anfrage.

| Funktion | Rückweg |
|---|---|
| `home.dhcp_settings` (Bereich, Ausnahmen, Dauer, DNS), `home.dhcp_fixed`, `home.dhcp_partners` | alte Werte; keiner, wenn vorher ein eigener DNS-Server eingetragen war |
| `home.dhcp_prepare`, `home.dhcp_start` | ausschalten |
| `home.dhcp_stop` | vorbereitet: wieder vorbereiten; eingeschaltet: keiner |
| `home.dhcp_take_over` (drittes Gateway springt ein) | keiner |
| `home.house_settings`, `home.house_devices`, `home.house_on`, `home.house_off`, `home.house_share_on`, `home.house_share_off` | alte Werte, Gegenstück |
| `home.backup_line_limits` (Prüfabstand, Datenvolumen; ohne Probe) | alte Werte |
| `home.wlan_guard_switch`, `home.wlan_guard_device`, `home.wlan_sensor` (ohne Probe: Er beobachtet nur) | alte Werte; keiner, wenn dabei ein anderer Wächter ausgeht oder ein Gerät nicht mehr beobachtet wird |

- **Der Dienst prüft vor der Frage.** `finalize` (Adressvergabe) und `planned` (Haus-Failover) rechnen dasselbe wie beim Speichern; sein Kürzel steht als `reason` in der Antwort.
- **Nur ein Gateway vergibt Adressen.** `home.dhcp_start` lehnt ab, wenn ein anderes im Heimnetz die Rolle hat, auch wenn beide vorher schon vorbereitet waren.
- **Ausschalten sagt, wer danach Adressen vergibt:** niemand, bis der Heimrouter es wieder tut. Solange das Haus-Failover an ist, wird es abgelehnt (`house_is_on`).
- **Adressen gehören nur einem.** Feste Adressen anderer Gateways und die des eingeschalteten Haus-Failovers lehnt der Dienst ab, im Bereich wie als feste Adresse. Hat ein Gerät die Adresse gerade, nennt die Seite es.
- **Partner** bleiben, solange das erste Gateway offline ist (`ha_first_offline`): Einer von ihnen vergibt dann die Adressen und hörte sofort auf.
- **Datenvolumen der Notleitung** sperrt den Tunnel, wenn es verbraucht ist. Senken warnt; läuft das Gateway gerade darüber und wäre es damit verbraucht, wird es abgelehnt (`used_up`).
- **Ohne „persönlich“** sagt niemand vorab, dass ein Gerät eine Adresse hat oder ein Gerät von Gästen ausgewählt ist: Die Person wird gefragt und liest, dass es so nicht geht.
- **Geräte** (feste Adresse, Haus-Failover, beobachtet) brauchen „persönlich“. Listen schickt GateControl ganz: Was andere Geräte betrifft, bleibt.
- **Nur in GateControl selbst:** eigene DNS-Server für die Geräte und die Auswahl der eigenen Funknetze für den Sensor.

### Verbünde und Gateway-Update (F6)

Alles fragt immer, auch im Vollzugriff. Bereich „Geräte und Gateways“.

| Funktion | Rückweg |
|---|---|
| `pools.create` (mit Gateways in ihrer Reihenfolge) | auflösen |
| `pools.settings` (Name, Arbeitsweise, Verteilung, Wartezeit, Hinweis bei Ausfall, ein und aus) | alte Werte |
| `pools.gateways` (die ganze Liste in ihrer Reihenfolge) | alte Liste |
| `pools.dissolve` | neu anlegen; keiner, wenn etwas darüber führte oder er aus war |
| `gateways.update` | keiner; steht allein in seiner Anfrage |
| `gateways.update_seen` | keiner |
| `gateways.down_after`, `gateways.port` | alte Werte |

- **Nie zwei zugleich** (`services/gatewayUpdateOrder.js`): Solange ein Gateway desselben Verbunds oder Heimnetzes ein Update macht oder danach noch nicht wieder arbeitet, lehnt `POST /gateways/:id/update` ab (`409 partner_updating`), für Claude und für die Seite. Nach `UPDATE_TIMEOUT_MS` (15 Minuten) zählt es nicht mehr.
  Geprüft wird beim Vorlegen, direkt vor dem Ausführen und im Endpunkt selbst. Vermerkt wird das Update in der Datenbank, bevor das Gateway davon erfährt; es gilt also auch nach einem Neustart.
- **Keine Antwort:** Stand die Verbindung schon, kann das Update laufen. Dann bleibt es vermerkt, der Endpunkt sagt `reason: 'no_answer'` und die Anfrage endet mit `needs_attention` (`gateway_no_answer`). Hat das Gateway sicher nichts bekommen oder abgelehnt, steht alles wieder wie vorher (`unreachable`, `cooldown`).
- **Die Seite nennt** Version vorher und nachher, wer einspringt, ob das Gateway die Adressen vergibt und ob das Internet zu Hause fehlen kann (`gatewayGoesOn`). Ob ein Gateway gerade erreichbar ist, steht als Hinweis da und gehört nicht zum Prüfwert.
- **Verbund mit Mitgliedern** entsteht ganz oder gar nicht. Bestätigt ein Gateway die neuen Einstellungen nicht in 10 Sekunden, ist es gespeichert, aber `needs_attention` (`gateway_silent`); zurücknehmen geht.
- **Weiterleitungen** kommen einzeln in einen Verbund, mit `addresses.*` und `hosts.*` (`group`). Die Sammelaktion `migrate-routes` und die einzelnen Endpunkte für Mitglieder sind `covered`.
- **Port:** GateControl stellt ihn nur bei sich um. Der Port der Gateway-Verwaltung und Ports bekannter anderer Dienste werden abgelehnt (`services/gatewayPort.js`), auch auf der Seite und beim Anlegen.
- **`bare`** (Endpunkte ohne `ok`): Als erledigt zählt eine Antwort mit Inhalt ohne `ok: false` oder Status 204.

### Sicherung und Updates (F7)

Alles fragt immer, auch im Vollzugriff und bei Zugriff auf Zeit. Eigener Bereich `maintenance`: nur „Fragen“ oder „Aus“. Bei Zugängen von vor dieser Version ist er aus (Migration `mcp_maintenance_off`), bis die Person ihn einschaltet.

| Funktion | Was die Rückfrage zeigt |
|---|---|
| `backups.run` | letzte Sicherung, wohin die neue geht (Server und eingeschaltete Speicherziele), wie viele aufgehoben werden, und wenn dafür ältere gelöscht werden, auf dem Server und auf jedem Speicherziel. Antwortet ein Speicherziel nicht, steht da, wie viele dort bleiben |
| `backups.verify` (ein Speicherziel) | Speicherziel, neueste Sicherung dort mit Größe. Gelesen wird nur zur Probe |
| `server.update`, steht allein in seiner Anfrage | Version vorher und nachher, letzte Sicherung und was über sie bekannt ist, was solange weg ist |

- **Ergebnis:** `facts(result)` eines Eintrags sind Zeilen wie die der Rückfrage. Die Seite der Anfrage zeigt sie, sobald sie erledigt ist. Dass eine Sicherung nicht lesbar oder unvollständig ist, ist ein Ergebnis und kein Fehler.
- **Läuft eine Sicherung** oder ihr Hochladen, wer immer sie gestartet hat, wird kein Update angefordert (`autobackup.busy`, `backup_running`), auch nicht über die Oberfläche. Im Modus „Automatisch“ beginnt das Update-Skript auf dem Server von selbst, darauf wirkt das nicht.
- **Hat die Prüfung genau dieser Sicherung** ergeben, dass sie nicht lesbar ist, steht das in Rot statt „Nie geprüft“.
- **„Geprüft“** steht nur da, wenn genau die letzte Sicherung von einem Speicherziel zurückgelesen wurde (`services/lastBackup.js`, `backup_targets.last_verify_detail.file`). Liegt sie nur auf dem Server, steht das als Auskunft da: Prüfen geht nur auf einem Speicherziel.
- **Alt** ist eine Sicherung ab 24 Stunden. Dann warnt die Rückfrage vor dem Update, verbietet es aber nicht; ebenso ohne Sicherung, und wenn darin etwas fehlt.
- **Update:** Es beginnt das Skript auf dem Server (`update.sh`), nicht GateControl selbst. Läuft es nicht, kommen Updates ohnehin von selbst oder gibt es nichts Neues, wird vor der Rückfrage abgelehnt (`no_updater`, `updates_itself`, `no_change`).
- **Von Hand bleiben** (`exceptions.js` `by_hand`): Sicherungen einspielen und löschen, Kopien vor Updates löschen, Protokolle löschen.

### Webadressen und Hosts (F2)

Alles steht im Bereich „Ins Internet öffnen“ und **fragt immer**. Es sind Adressen der Person.

| Funktion | Rückweg |
|---|---|
| `routes.add` (Webadresse für ein Gerät im VPN oder Heimnetz), `routes.add_port` (TCP/UDP) | löschen |
| `routes.point` (Ziel), `routes.visible` (Internet oder nur VPN), `routes.rename` (Domain), `routes.note`, `routes.watch` | alte Werte |
| `routes.check`, `routes.check_name`, `routes.certificate_retry`, `routes.reset_breaker` | keiner nötig |
| `routes.delete`, `routes.remove_logo`, `routes.remove_background` | keiner |
| `hosts.create`, `hosts.add_entry` | löschen |
| `hosts.change` (Name, weitere Namen, Adresse im Heimnetz, Notiz), `hosts.switch` | alte Werte |
| `hosts.follow_domain`, `hosts.delete` | keiner |

- **Der Zustand danach zählt.** Ist eine Adresse danach im Internet, ist die Wirkung `outward`, auch wenn nur ihr Ziel wechselt. Ist sie ausgeschaltet, aber fürs Internet eingestellt, steht da, dass sie beim Einschalten offen ist. Die Seite zeigt, wohin sie führte und wohin sie führt.
- **Öffnen geht nur einzeln** (`single` in `plan`): nichts anderes in der Anfrage, auch kein zweites Öffnen. Das gilt auch für `routes.create` und `routes.switch`. Ausnahme ist nur das Zurücknehmen: Es stellt her, was vorher offen war, und zeigt jeden Schritt.
- **Neues wird geschlossen angelegt** und erst geöffnet, wenn der Name hierher führt und die Anmeldung davor hält. Bis dahin ist sie gekennzeichnet wie eine Adresse von Claude mit Ende (`mcp_web`, höchstens 1 Stunde). Klappt es nicht, endet sie sofort, wird nicht mehr ausgeliefert und so oft entfernt, bis es geht. Steht sie, gehört sie der Person und hat kein Ende. Die Vorgabe der Domain wird dadurch nie „Internet“. Ein neuer Host ist immer nur im VPN, auch wenn die Domain anderes vorgibt.
  `hosts.add_entry` richtet sich nach der Domain; steht die auf Internet, sagt es die Seite, und der Eintrag zählt als Öffnen.
- **Ziele** (`leads.js`): ein Gerät im VPN, oder eine IPv4-Adresse hinter einem Gateway oder Verbund. Nie GateControl selbst, ein Gateway oder Loopback, auch nicht als „Gerät“. Ob die Namen von GateControl zu dieser Adresse im Heimnetz führen, wird direkt vor dem Schreiben geprüft (`leads_to_gatecontrol`); lässt es sich nicht feststellen, sagt es die Seite, aber nur für Ports, auf denen GateControl selbst läuft (80, 443 und der eigene). Ein Netz, das das Gateway nicht kennt oder nicht gemeldet hat, steht als Warnung da.
- **Nicht änderbar** sind Adressen von CON10ER (`managed`), Adressen, die Claude mit Ende angelegt hat (`made_by_claude`, dafür gibt es `routes.close`), und Adressen, über die GateControl erreicht wird (`own_way`).
- **Prüfen** geht nur bei Namen und Adressen, die es hier schon gibt. Sonst ließe sich über eine DNS-Abfrage etwas hinaustragen.
- `POST /routes/batch`, `/routes/relocate` und `PUT /routes/:id/toggle` sind keine eigenen Funktionen (`covered`): Mehrere Adressen sind mehrere Schritte, höchstens 10, jeder für sich zu sehen.

- **Fertig heißt übernommen.** Ist etwas gespeichert, aber der Webserver hat es nicht angenommen, heißt der Schritt „Bitte nachsehen“ (`not_served`), und GateControl versucht es weiter (`served.js`, `caddySync.syncUntilDone`). Gehört der Webserver einer anderen GateControl-Installation, heißt es `other_web_server`: Dort versucht GateControl nichts, und so steht es auch da. Lehnt der Webserver ab, bekommt er sofort wieder den alten Stand. Gelingt das nicht gleich, heißt es `putting_back`, nicht „alles wie vorher“. Das gilt für jedes Anlegen, Ändern, Schalten und Löschen einer Adresse oder eines Hosts. Eine neue Adresse bleibt bestehen. Zurücknehmen lässt sich der Schritt wie sonst, wenn die Stelle genau dem entspricht, was er wollte.

Noch nicht aufrufbar: „Scan in Ordner“ (`scan-to-folder`, legt einen Weg ins Netz an, kommt mit F9) und die übrigen Felder von `PUT /routes/:id` (Web-Firewall F8).

### Wer hineinkommt (F3)

Bereich „Ins Internet öffnen“, **fragt immer** (`entrance.js`).

| Funktion | Rückweg |
|---|---|
| `routes.set_sign_in` (Anmeldung davor stellen oder ändern) | alte Anmeldung, oder entfernen; keiner, wenn die alte so nicht mehr angenommen würde |
| `routes.remove_sign_in` | nur bei Code per E-Mail; Passwort und App-Schlüssel sind weg |
| `routes.allow_devices` (Zugriffsliste) | alte Liste |
| `routes.add_times`, `routes.change_times`, `routes.remove_times` (Zugriffszeiten) | alte Zeiten |
| `routes.end_guest_link`, `routes.end_guest_links` | keiner |
| `routes.refusal` (was man von außen an gesperrten Adressen sieht) | alter Wert, außer einer Weiterleitung, die nicht angenommen wird |
| `routes.new_defaults` (Vorgaben des Routenschutzes) | alte Werte |
| `routes.accept_risk`, `routes.warn_again` („Ist Absicht“) | das jeweils andere |

- **Weiter öffnen steht allein.** Lässt eine Änderung mehr Leute oder zu mehr Zeiten hinein als bisher, ist sie `single`, auch bei Adressen, die nur im VPN gelten; im Internet ist sie zusätzlich `outward`. Dazu zählen auch jede Änderung einer vorhandenen Anmeldung und eine weitere Vorgabe für die Länder. Die Seite sagt, wer danach hineinkommt. „Jeder im Internet“ steht nur da, wo auch keine Zugriffsliste gilt. Endet mit dem letzten Freigabe-Link auch die Tür, die nur diese Links hatten, zählt das ebenso.
- **Kein Geheimnis geht hier durch.** Ein Passwort oder der Schlüssel einer App kann bleiben, wenn die Person ihn eingerichtet hat, aber nicht angelegt oder geändert werden. Dafür gibt es keinen Parameter. Den Text einer eigenen Sperrseite kann Claude auch nicht schreiben.
- **Die E-Mail-Adresse für den Code** steht auf der Seite. Ist es nicht die der Person, warnt sie. Claude bekommt sie nicht zurück und kann sie auch nicht erraten: Nennt es eine Adresse, wird immer gefragt, und dass alles schon so ist, liest nur die Person.
- **Nach dem Einrichten wird nachgesehen, ob die Anmeldung wirkt** (`loginGate.js`). Lässt es sich nicht feststellen, heißt es `needs_attention` mit `login_not_sure`. Bei Adressen mit Zugriffsliste oder Zertifikat geht das Nachsehen nicht.
- **Wer schon angemeldet ist:** Die Seite sagt, wenn sich alle oder nur die Apps neu anmelden müssen (`routeAuth.endedBy`). Freigabe-Links und ihre Gäste bleiben, auch das steht da, mit ihrer Zahl. „Alle Freigabe-Links beenden“ meldet alle Gäste ab, wer sich anders angemeldet hat, bleibt. Endet der letzte Link einer Adresse, die nur Freigabe-Links kennt, kommt niemand mehr hinein.
- **Zweiter Faktor** nur zusammen mit dem Passwort, alles andere wird vor der Bestätigung abgelehnt (`only_with_password`).
- **Fertig heißt übernommen** gilt hier ebenso (siehe Webadressen und Hosts).
- **Weiterleitung der Sperrseite:** nur feste Adressen mit https, nicht zu einer Adresse, die selbst gesperrt ist. Steht eine gespeichert, die nicht angenommen wird (`unusedRedirects.js`), sagt die Seite nur, dass es sie gibt. Der Wert steht weder dort noch in einer Antwort oder im Protokoll, und zu ihm führt kein „Rückgängig“.
- **Zugriffszeiten** gelten nach der Uhr des Servers. Haben sie einen ersten oder letzten Tag, sagt die Seite, dass die Grenze an anderen Tagen nicht gilt. Ausgeschaltete Regeln und Geräte sind als solche gekennzeichnet. Die Seite zeigt auch die übrigen Zeiten der Adresse und sagt, wenn sie danach gerade gesperrt ist (`notes`: das hängt von der Uhrzeit ab und wird nicht mitbestätigt).
- **Die Zugriffsliste** nennt jedes Gerät mit Namen und der Person, der es gehört (geht es inzwischen an jemand anderen, heißt es `changed`), auch die, die über eine Person hineinkommen oder herausfallen.
- `POST /settings/route-guard/routes/:id/vpn-only` ist keine eigene Funktion (`covered`), dafür gibt es `routes.visible`. Noch nicht aufrufbar: die Vorschau der Berechtigten (`access/preview`, mit den Personen in F10) und neue Freigabe-Links (F12, der Link ist ein Geheimnis).

### Netz des VPN, auf Probe

Bereich `server` („Server und Schutz“: Fragen, Aus), nach dem Update aus. `network.dns` trägt `trial`: Nach der Bestätigung gilt sie 3 Minuten auf Probe und geht von selbst zurück, wenn die Person nicht „Passt so“ drückt (docs/feature-net-trial.md). Sie steht immer allein in einer Anfrage (`alone`). Rückgängig geht wieder auf Probe.

Eine Probe zeigt nur, ob die Person GateControl noch erreicht. Alles andere steht vorher auf der Seite:

- **DNS:** Loopback, `0.0.0.0`, Broadcast, Multicast, Link-Local und reservierte Netze gehen nicht (`invalid`). „GateControl“ heißt nur die VPN-Adresse des Servers; was sonst in `GC_WG_DNS` steht, heißt „Vorgabe des Servers“. Jeder Server außerhalb von VPN und Heimnetz hat seine eigene Warnung (`dns_sees`), auch wenn er die Vorgabe ist, ebenso jedes Gerät im VPN, das nicht der Person gehört, und der Rechner, auf dem Claude arbeitet (`dns_sees_claude`). Im VPN steht der Name des Geräts dabei, sonst `dns_nobody`.
- **Welche Geräte:** Übernimmt kein Gerät die Server, wird es gar nicht vorgelegt (`for_nobody`), auch nicht zum Zurücknehmen (`undo_for_nobody`, mit Verweis auf die Einstellungen): Niemand könnte „Passt so“ drücken. Übernehmen es nur Geräte anderer Personen, steht das da (`dns_only_others`), ebenso, wie viele der übernehmenden Geräte den DNS-Schutz verlassen (`dns_unprotected`, nur wenn er bisher galt). Sonst nennt die Seite die Zahl und die Geräte, für die die Einstellung noch gar nicht gilt (`dns_later_…`, `services/peerDns.js`). Sie sagt, wer die DNS-Server übernimmt und wie ein Gerät danach zurückkehrt (`dns_takers`, `dns_back`).

Der getrennte Tunnel (`PUT /settings/split-tunnel`) bleibt in `pending.json`: Die Apps kehren nach dem Zurückstellen nicht zum alten Stand zurück (docs/feature-net-trial.md, Abschnitt 1).

### Regeln für ändernde Funktionen

Sie gelten für **jede** Funktion in `catalog/changes/`, auch für die der Plugins.

**Was die Person beim Bestätigen nicht erfährt, aber wissen müsste, steht auf der Seite.** Dazu gehört auch „nicht bekannt“: Was GateControl nicht feststellen kann, sagt es, statt zu schweigen.
Festes steht in `lines` und `warnings` und ist Teil der Bestätigung. Was vom Augenblick abhängt oder davon, wer gerade hinsieht, liefert `notes`; es wird gezeigt, aber nicht mitbestätigt. Wo eine Bestätigung den eigenen Rückweg abschneiden würde, nennt `notFrom` die Geräte, von denen aus sie nicht geht (`own_device`).

1. **Verglichen wird alles, was wirkt.** `state` nennt, was die Seite zeigt, und dazu einen Prüfwert über die **ganze** Zeile und alles, was daran hängt (`place.js`): weitere Ziele, Spiegelung, ein Verbund von Gateways mit seinen Mitgliedern, Filter, Zugriffsliste samt der Geräte berechtigter Personen, Anmeldung, Zeitfenster, weitere Namen.
   Ausgenommen ist nur, was dort als Messwert oder Ereignis benannt ist, und bei Webadressen der Name des Geräts dahinter: Er steht auf der Seite, ist aber kein anderer Ort. Eine neue Spalte oder Tabelle zählt damit von selbst. Was auf dem Vorgabewert seiner Spalte steht, bleibt draußen: Eine neue Spalte entwertet so keinen älteren Prüfwert. Wer die Rechnung **oder die Vorgabe einer Spalte** ändert, erhöht `NOW` in `place.js`; `tests/fixtures/mcp-defaults.json` hält die Vorgaben fest. Der Prüfwert ist mit einem Schlüssel gebildet, denn in den Zeilen stehen auch Prüfsummen von Passwörtern.
2. **Gezeigt wird jedes Ziel.** Jede Stelle, zu der etwas führt oder die eine Kopie bekommt, steht als eigene Zeile da, ebenso die Zahl der erlaubten Geräte.
3. **Keine Antwort heißt „Bitte nachsehen“.** Antwortet ein Endpunkt nicht rechtzeitig, ist der Schritt `attention` und die Anfrage `needs_attention`, nie `failed`: „alles wie vorher“ wäre geraten. Bis er wirklich fertig ist, ist **genau diese Stelle** gesperrt (`held`), für Claude und für die Person; alles andere läuft weiter. Danach lässt es sich nur zurücknehmen, wenn die Stelle genau dem entspricht, was der Schritt wollte (`reached`). Sonst war es jemand anderes.
4. **Namen, die Claude vergeben hat, stehen nie allein.** Hat es ein Gerät umbenannt, steht 7 Tage lang der frühere Name dabei, überall wo eine Bestätigungsseite das Gerät nennt (`names.deviceOf`). Vergibt die Person danach selbst einen Namen, endet das. Ein neuer Name darf keine Adresse enthalten und
   keinem anderen Gerät bis auf Groß- und Kleinschreibung, Punkte, Striche oder Leerzeichen gleichen. Zurück zum alten Namen geht immer. Dasselbe gilt für alles andere, dem Claude einen Namen geben kann.
5. **Texte** laufen durch `plain.js`: nichts Unsichtbares, höchstens zwei Zeichen übereinander. In der Begründung werden Anführungszeichen ersetzt, damit sie die der Seite nicht schließen kann. Umlaute und fremde Schriften bleiben.
6. **Zwei Schritte einer Anfrage** dürfen weder dieselbe Stelle ändern noch denselben Endwert beanspruchen (`claims`).
7. **Halb Ausgeführtes** steht im Protokoll je Schritt so, wie es ist, und lässt sich zurücknehmen.
8. **Mitteilungen über Gescheitertes** kommen je Zugang höchstens alle 10 Minuten, aber nur für das, was Claude ohne Rückfrage tun wollte. Was die Person bestätigt hat und was „Bitte nachsehen“ heißt, wird immer gemeldet. Alles steht im Protokoll.
9. **Kein Erraten:** Was eine Ablehnung über Vorhandenes verrät (`taken`), gibt es nur, wenn „Nachsehen“ an ist, sonst heißt es allgemein `not_possible`.

### Tests, ohne die nichts dazukommt

- **Vollständig:** Ein Verwaltungs-Endpunkt ohne Eintrag und ohne begründete Ausnahme macht die CI rot, ebenso `always: false` ohne `why`.
- **Köder:** Jede Funktion, lesend **und ändernd**, läuft gegen gesetzte Köder-Geheimnisse, auf drei Wegen: in der Datenbank und in Antworten von außen (so weit sie dort etwas zum Beschreiben hat, die Zahl steht in der Ausgabe des Tests), in jedem Text und jedem Objekt
  ihrer echten Antwort, und in jedem Text der Form, die das Verzeichnis beschreibt. Gesucht wird in der Antwort, in Fehlertexten und im Protokoll. Antworten, die selbst ein Geheimnis sind (Einladung, Freigabe-Link, Einrichtungspaket,
  MQTT-Passwort), tragen `secretOut` und liefern dem Modell „verborgen“.
- **Gesperrt:** jede gesperrte Funktion über Verzeichnis, Plugin-Weg, Mehrfachschritt und normale API.

## Anfragen und Bestätigung (Teil B)

| `state` | Bedeutung |
|---|---|
| `open` | wartet auf die Person |
| `approved`, `running` | freigegeben (mit `via: "rule"` ohne Rückfrage), läuft. Anfragen laufen nacheinander |
| `done` | alle Schritte erledigt |
| `failed` | ein Schritt ging nicht, an seiner Stelle gilt der Stand von vorher |
| `needs_attention` | bei einem Schritt ist nicht sicher, was gilt |
| `changed` | die Stelle ist nicht mehr wie gezeigt oder die Stufe ist strenger geworden (`stricter`): dieser Schritt und alle danach liefen nicht |
| `rejected`, `expired` | abgelehnt, niemand hat entschieden |
| `canceled` | abgebrochen, `code`: `stopped`, `off`, `identity`, `moved`, `owner`, `computer`, `license`, `refused`, `restart`, `updated`, `restored`, `digest` |

Zustand eines Schritts: `waiting`, `running`, `done`, `failed`, `attention`, `skipped`. Jeder Wechsel vergleicht den alten Zustand in der Datenbank.

- **Prüfsumme** über Zugang, Person, Version des Servers und des Verzeichnisses, Begründung, Ablauf und je Schritt in fester Reihenfolge Funktion, Wirkung, Parameter, Zustand vorher und **alle Anzeigetexte** (Schlüssel und Werte).
  Den Satz in der Sprache der Person bildet derselbe Serverstand; nach einem Update verfallen offene Anfragen. Die Bestätigung gilt genau für sie: `reauth.begin(user, 'mcp:<Anfrage>:<Prüfsumme>')`.
- **Hat die Person einen Passkey, der zählt, dann nur dieser.** Ohne Passkey der Code der 2FA-App, mit dem Hinweis, dass ein Passkey besser ist: Ein Code lässt sich auf einer nachgebauten Seite abfangen, ein Passkey ist an den Namen von GateControl
  gebunden. Das gilt für jede Anfrage und den Zugriff auf Zeit. Das Passwort allein genügt nie. Wer keinen zweiten Faktor hat, kann den Zugang nicht einrichten.
- **Nur die Person, der der Zugang gehört.** Andere Administratoren sehen und stoppen, bestätigen aber nicht. Von der VPN-Adresse des Rechners, auf dem Claude läuft, wird abgelehnt. Das ist nur eine Hilfe gegen Versehen: Derselbe Rechner
  erreicht GateControl auch am VPN vorbei. **Schutz ist der Faktor.**
- **Auf dem Server-Rechner** (`services/mcp/onServer.js`): Arbeitet Claude auf dem Rechner, auf dem GateControl selbst läuft, bestätigt nur ein anderes Gerät im VPN (`over_vpn`), kein Gateway. Ablehnen und Anhalten gehen überall.
  Erkannt wird der Rechner an seiner VPN-Adresse, die dann eine des Servers ist, und vermerkt in `mcp_accesses.on_server` (Migration 202). Der Vermerk geht nie von selbst weg. Sieht GateControl die Adressen des Servers nicht
  (Container mit eigenem Netz), fragt die Seite beim Verbinden mit Ja oder Nein, ohne Antwort wird kein Zugang angelegt (`on_server_unknown`). Wer dort schon verbunden war, bekommt den Hinweis einmal (`mcp_access_server`), abgeschaltet wird nichts.
  Als anderes Gerät zählt jedes eingeschaltete VPN-Gerät, auch ein gerade erst angelegtes. Der Passkey oder Code der Person ist immer nötig.
  Gegen ein Konto, das dort root werden oder Docker benutzen darf, hilft das nicht. Das sagt die Seite. Für andere Rechner gilt die Regel nicht.
  Solange so ein Zugang besteht, ist auch alles, was Claude in der Cloud **mehr** gibt, einem anderen Gerät im VPN vorbehalten (`accesses.cloudFrom`, `cloud_over_vpn`): einschalten, eine neue Verbindung öffnen und ihr zustimmen (so wird auch verlängert),
  mehr sehen oder ändern lassen. Geprüft wird vor der Bestätigung und noch einmal, bevor es gilt. Ausschalten, abbrechen, ablehnen und beenden gehen überall. Bestehende Cloud-Zugänge und ihre Anfragen bleiben, wie sie sind.
  Eine einzelne Anfrage aus der Cloud bestätigt der Passkey, von überall. Auf welchem Rechner der Browser dabei läuft, kann GateControl nicht sicher erkennen; das Handbuch rät zu einem anderen Gerät als dem Server.
  **Endet der Zugang auf dem Server**, gilt das noch 24 Stunden weiter, ebenso für „Wieder erlauben“ und für Claudes Netzänderung auf Probe (`onServer.ended`, `accesses.serverAt`). Gezählt wird ab dem Entfernen (`revoked_at`) oder, wenn Rechner oder Person
  gelöscht wurden, ab der letzten Runde, die beide noch sah (`mcp_accesses.server_seen`, alle 30 Sekunden). Umbenannt, ausgeschaltet, abgelaufen oder anders eingeordnet ist er noch da, dann gilt die Regel ohne Ende. Antwort und Seite nennen den Zeitpunkt.
- Gültig 15 Minuten. Direkt vor jedem Schritt wird der Zustand mit dem gezeigten verglichen und die Stufe am **dann** geltenden Zustand neu berechnet. Weicht etwas ab oder wird die Stufe strenger: `changed`, nichts wird geschrieben.
- Höchstens 10 Schritte je Anfrage. `identity` und `outward` stehen nie mit etwas anderem in einer Anfrage, und was etwas ins Internet öffnet, steht allein (`single`). Ausnahme ist das Zurücknehmen: War eine Webadresse vorher offen, steht das Öffnen zusammen mit dem Rest der Anfrage da, zuerst, mit Warnung und immer mit neuer Bestätigung. Die Seite zeigt die strengsten zuerst und nennt die Reihenfolge der Ausführung.
- Einmal: `open → approved → running` je Wechsel nur einmal möglich. Startet der Server mitten in einem Schritt neu, sieht er nach, was gilt, und wiederholt nie. Freigegebenes, das noch nicht begonnen hat, verfällt dann.
- `request_key` oder gleicher Inhalt liefert die offene Anfrage zurück. Höchstens 5 offene. **Höchstens eine offene Mitteilung über Anfragen** je Zugang: Die nächste kommt, wenn über die erste entschieden ist.
  Warnungen (Öffnung ins Internet, Zugang ein oder aus, Bremse) warten nie dahinter.
- Drei Ablehnungen in einer Stunde für dieselbe Funktion am selben Ziel: 1 Stunde Pause dafür, auch bei anderem Inhalt. Fünf Ablehnungen insgesamt: 1 Stunde Pause für alles, was fragt.
- Die Seite lässt sich nicht einbetten (`frame-ancestors 'none'`).
- „Lieber mit Anmeldung davor“ erzeugt eine **neue** Anfrage mit eigener Prüfsumme.
- Die Begründung des Modells: höchstens 200 Zeichen, ohne Steuer- und Richtungszeichen, als Textknoten. Geheime Eingaben erscheinen als „neuer Wert, verborgen“, Domains mit Umlauten zusätzlich als Punycode.
- Mitteilung aufs Handy nur an die Person des Zugangs, ohne Namen und Domains (Sperrbildschirm). Sie steht in keiner Regel der Mitteilungszentrale und kommt auch an,
  wenn dort, am Gerät oder für ein Thema etwas ausgeschaltet ist (`hub.emitMcp`). In Ruhezeiten kommt sie ohne Ton. Ablehnen geht dort direkt, bestätigen nur auf der Seite. Der Knopf „Ansehen“ kommt mit der Seite (D).

Die Seite „Freigaben“ des Assistenten bekommt dafür einen Reiter. Getrennt bleiben Richtlinie, Zähler und Protokollzeile: Der Zugang braucht den eingebauten Assistenten und dessen Anbieter nicht.

## Bremse

Sie zählt je **Zugang und Person**, in der Datenbank, für alles ohne Rückfrage: im Zugriff auf Zeit und bei „allein“ in `vpn_own`, `devices`, `home` und `plugins`. Neues Einschalten setzt nichts zurück.
Pause nach 30 Änderungen in 10 Minuten, 100 in 6 Stunden, 200 in 24 Stunden; ins Internet 3 je Stunde, 10 in 24 Stunden; Löschungen 5 je Stunde, 15 in 24 Stunden. In der Pause fragt **alles**, bis die Person etwas von diesem Zugang bestätigt hat; danach zählt es neu. Zeit allein, Aus- und Einschalten und ein Neustart heben sie nicht auf.

## Persönliches

Was persönlich ist, fragt Claude **einzeln je Art** an, und die Person erlaubt es für 15 Minuten, 1, 8 oder 24 Stunden. Voreingestellt ist der Bereich „Aus“. Code: `grants.js` (die Zeit), `personal.js` (Arten und ihr Zuschnitt).

**Ablauf:** `gc_read` auf eine persönliche Funktion ohne laufende Erlaubnis legt eine Anfrage `personal.look { kind }` an und nennt ihre Nummer; für alle Funktionen derselben Art ist es dieselbe. Die Person wählt `minutes` und bestätigt Art **und** Dauer
(beides steckt in dem, was sie mit Passkey oder Code bestätigt). Danach liest `gc_read`. `personal.look` steht allein in seiner Anfrage. Ein falscher Parameter wird vorher gesagt und fragt niemanden.

| Art | Funktionen | Was Claude sieht |
|---|---|---|
| `activity` | `logs.activity` | was sie sicher selbst getan hat (`HERSELF`, oder `actorId`/`by` nennt sie), ihre Anmeldungen und was ihren Geräten von selbst geschah; dazu Einträge von GateControl und Gateways aus einer festen Liste (`NOBODYS`) |
| `requests` | `logs.requests`, `waf.events` | was von den VPN-Adressen ihrer Geräte kam; dazu Anfragen der Gateways an GateControl selbst |
| `home` | `home.devices` | jedes Gerät mit Name, Hersteller, Adresse, Nummer, Stand und Profil. Online, zuerst und zuletzt gesehen, Ports nur bei ihren eigenen |
| `traffic` | `peers.traffic`, `status.top_devices`, `status.traffic` | ihre Geräte, auch in den Summen. Kein Gateway: Darin steht, wann zu Hause jemand etwas tut |
| `notices` | `notices.history`, `notices.get`, `notices.devices` | an sie gerichtete über GateControl, Gateways und ihren Zugang; ihre eigenen Geräte |
| `plugins` | `plugins.logs`, `edge.logs`, `gateways.update_failure` | Warnungen und Fehler, den Text nur von Plugins auf `LOG_OPEN` |
| `ai` | `ai.requests`, `ai.usage` | was sie verursacht hat, ohne Fragen und Antworten |

- **Nichts, was jemand anderem gehört oder gehören könnte.** Gesucht wird zuerst, was ihr oder niemandem gehört, dann wird gezählt und geblättert. So verrät keine Lücke, Seitenzahl oder Summe, dass jemand anderes etwas getan hat. Jede Antwort trägt denselben Satz (`left_out`),
  auch wenn nichts fehlt, ohne Zahl und Namen. Ein fremdes Gerät und eines, das es nicht gibt, werden gleich beantwortet.
- **Im Zweifel fehlt es:** Zugriffe aus dem Internet und aus dem Netz hinter einem Gateway, Geräte ohne Person, Einträge ohne erkennbare Person, Mitteilungen von Plugins. Ein neuer Eintrag im Aktivitätsprotokoll fehlt, bis ihn jemand in `NOBODYS` einträgt.
- **Was jemand anderes an ihrem Konto getan hat, fehlt** mit Zeit und Herkunft; `userId` im Protokoll ist oft das betroffene Konto, nicht wer es war. IP-Adressen stehen nie im Aktivitätsprotokoll für Claude.
- Die Anfrage sagt, dass Gesehenes zur Verarbeitung an Anthropic geht und weitergegeben werden könnte.
- **Ein Gerät gehört ihr erst, seit es ihr gehört** (`mcp_device_since`, Trigger bei neuer Person oder neuer Adresse). Was davor war, fehlt. Für alles von vor Migration 195 gilt deren Zeitpunkt.
- **Ein Konto erst, seit es ihres ist:** Nach dem Einspielen einer Sicherung können Nummern und Namen von Konten jemand anderen meinen. Aktivitäten, Mitteilungen und Nutzung der KI von davor fehlen deshalb (`mcp.accounts_since`), ebenso alles von vor dem Anlegen des Kontos.
- **Nie, mit keiner Erlaubnis** (`not_given`, ohne `kind` im Verzeichnis): Profile, Anmeldungen und Standorte von Personen, Werbefilter mit Abfragen je Gerät, WLAN-Wächter, gefundene Dienste im Heimnetz, Sperren, Diagnosepakete, Verlauf des Virenscans. Mails, Chats, Tresor, Dateien und Notizen stehen gar nicht im Verzeichnis.
- Ändernde Funktionen, die verraten, wer zu Hause ist (`right: 'home'`), brauchen beim Anlegen die laufende Art `home` (`personal_first`). `right` und `aloneWith` nennen immer eine Art; ein anderer Name ist ein Fehler im Verzeichnis und hält den Start der Funktionen an.
- **In Protokollen** steht nur Art, Dauer, Ende und wie oft nachgesehen wurde, nie Parameter oder Inhalt, auch nicht bei einem Fehler.

### Wann es endet

Gilt für jede Art und für den Zugriff auf Zeit. Gefragt wird bei **jeder** Verwendung (`grants.live`), vor dem Nachsehen und noch einmal, bevor die Antwort hinausgeht; Teile langer Antworten gehen mit weg.

- zur Uhrzeit `ends_at` oder nach der Laufzeit mit der Uhr des Prozesses, was zuerst kommt; bei einem Sprung der Systemuhr um mehr als eine Minute
- „Beenden“, durch jeden Administrator, von überall, ohne Bestätigung
- „Alles stoppen“, Zugang aus, entfernt oder aus irgendeinem Grund unwirksam; der Bereich „Persönliches“ auf „Aus“ (nur die Arten)
- Neustart von GateControl, eingespielte Sicherung

Verlängern geht nicht, auch nicht durch eine zweite Bestätigung (`running`). Was endete, kommt nicht wieder, wenn der Grund wegfällt.

## Zugriff auf Zeit (Teil G)

Alltägliches ohne Rückfrage, eine Weile. `minutes` ist genau `15`, `60` (Vorgabe), `480` oder `1440`, alles andere 400.

- **Ohne Rückfrage:** was das Verzeichnis gelockert hat (`always: false`), und je Fall, was `plan()` mit `timed` freigibt. Bei Webadressen nur, was **dieser Zugang selbst für diesen Rechner** angelegt hat und was im VPN bleibt: anlegen mit `routes.create` und ein- und ausschalten, solange niemand sonst etwas daran geändert hat.
  Jede andere Adresse fragt, was auch immer damit geschieht: aus, ein, umbenennen, umleiten. Sonst landete, wer die gewohnte Adresse öffnet, bei einem Programm auf diesem Rechner.
- **Fragt weiter:** alles, was nach außen öffnet oder außen schon offen ist, Löschen, schwer Umkehrbares, Ports, Hosts, Anmeldung, Zugriffsliste, Zugriffszeiten, Schutz, Server, Personen, Persönliches. Ein Bereich auf „Aus“ bleibt aus.
- Einschalten mit Passkey oder Code, nur durch die Person, nicht von der VPN-Adresse des Rechners. Vorher eine Sicherung; scheitert sie, bleibt er aus (`no_backup`). Fehlt etwas darin, bleibt er auch aus und nennt es (`backup_incomplete` mit `missing`, `without`); erst eine zweite Bestätigung genau dafür schaltet ihn ein, mit derselben Sicherung. Danach wird alles noch einmal geprüft.
- Die Stufe wird vor **jedem** Schritt neu berechnet. Endet er mitten in einer Anfrage, wird der laufende Schritt fertig, der nächste beginnt nicht (`stricter`).
- Ab 8 Stunden alle 3 Stunden eine Meldung mit der Zahl der Änderungen und „Beenden“. Ohne ein Gerät, das Meldungen bekommt, sind 8 und 24 Stunden nicht wählbar (`no_device`).
- Weitere Sicherung alle 6 Stunden, wenn sich etwas geändert hat; gelingt sie nicht oder fehlt mehr darin als bestätigt, endet er. Die erste bleibt bis 7 Tage nach dem Ende, auch wenn die Aufbewahrung kürzer ist.
- **Die Bremse beendet ihn** (`brake`), statt nur zu pausieren, und die Person bekommt eine Mitteilung. Schaltet sie ihn neu ein, zählt es neu. Jede Änderung trägt `grant_id`; `GET /accesses/:id/full` zeigt, **was bleibt**, mit „Rückgängig“ je Eintrag.
- **Rotes Band auf jeder Seite der Verwaltung** (`claude-band.js`, `GET /full`), für jeden Administrator: welcher Rechner, wie lange noch, „Sofort beenden“ ohne Bestätigung. Offene Seiten erfahren Beginn und Ende über `/api/v1/events`. Die Restzeit kommt vom Server (`secondsLeft`), nicht von der Uhr des Browsers.
- **„Alles zurücknehmen“** (`POST /accesses/:id/full/undo`): eine Bestätigung für genau die Liste auf der Seite. Die neueste Änderung zuerst, jede mit eigener Anfrage und denselben Prüfungen wie einzeln; was sich nicht zurücknehmen lässt oder etwas ins Internet öffnen würde, bleibt stehen. Es läuft im Hintergrund weiter (`busy`).

## Endpunkte für Menschen (Teil B, D, G)

Basis `/api/v1/mcp`, nur Administrator-Sitzung, CSRF. Fehler wie überall `{ ok: false, code, error }`.

| Weg | Wirkung |
|---|---|
| `GET /` | Lizenz, Not-Aus, `factor` (womit die Person bestätigen kann), Bereiche mit Auswahl und Vorgabe, Zugänge mit `problem` |
| `POST /accesses`, `PUT /accesses/:id`, `DELETE /accesses/:id` | Zugänge. Anlegen, einschalten und jede Lockerung eines Bereichs brauchen eine Bestätigung, Verschärfen und Ausschalten nicht. Ein Zugang nennt seine offenen Webadressen (`addresses`) |
| `GET /requests`, `GET /requests/:id` | Anfragen. Welche Seite beim DNS-Schutz erlaubt werden soll, steht nur für die Person selbst darin (`private` des Eintrags); für andere Administratoren „eine Seite“, ohne Claudes Begründung und mit `digest: null` |
| `POST /requests/:id/confirm`, `POST /requests/:id/approve` `{ digest, minutes?, confirmation }` | bestätigen; `minutes` genau dort, wo etwas auf Zeit erlaubt wird |
| `POST /requests/:id/reject` | ablehnen, jeder Administrator, von überall |
| `POST /requests/:id/undo` (E) | zurücknehmen |
| `POST /requests/:id/behind-sign-in` (E2) | „Lieber mit Anmeldung davor“: dieselbe Anfrage neu, mit Anmeldung vor dem, was sie öffnet. Sie ist damit noch nicht bestätigt |
| `POST /accesses/confirm`, `POST /accesses/:id/confirm` | Bestätigung beginnen, mit demselben Körper wie danach. Sie gilt nur für genau diese Änderung und den Stand, auf dem sie aufsetzt |
| `GET /accesses/:id/full` (G) | Zugriff auf Zeit, der laufende oder letzte, mit dem, was er geändert hat |
| `POST /accesses/:id/full/confirm` `{ minutes }`, `POST /accesses/:id/full` `{ minutes, confirmation }`, `DELETE /accesses/:id/full` (G) | Zugriff auf Zeit ein, aus. Aus ohne Bestätigung, jeder Administrator |
| `POST /accesses/:id/full/undo/confirm`, `POST /accesses/:id/full/undo` `{ requests, confirmation }` (G) | mehrere Änderungen daraus zurücknehmen → 202 |
| `GET /full` (G) | wo gerade ein Zugriff auf Zeit läuft |
| `DELETE /accesses/:id/personal/:kind` (G) | eine Art von Persönlichem beenden, ebenso |
| `POST /stop` | „Alles stoppen“, ohne Bestätigung |
| `POST /resume/confirm`, `POST /resume` `{ confirmation }` | wieder erlauben, nicht von einem Rechner mit Zugang |
| `GET /log` (D) | Protokoll |

`GET /requests?access=&state=open|closed&limit=`. Eine Anfrage trägt `can: { approve, reject }` und, wenn sie offen ist und diese Person hier nicht bestätigen kann, `whyNot`: `not_yours` oder `same_computer`.

| HTTP | `code` |
|---|---|
| 400 | `invalid` (`field`) |
| 403 | `confirm_required`, `confirm_failed`, `factor_new` (`from`), `not_yours`, `same_computer`, `license` |
| 404 | `not_found` |
| 409 | `closed` (`state`, `by`, `at`), `expired`, `digest`, `exists`, `stopped`, `not_stopped`, `no_access`, `running`, `no_device`, `no_backup`, `confirm_expired`, `confirm_unavailable` (`methods`) |
| 429 | `confirm_locked` |

**„Alles stoppen“** übersteht Neustart und das Einspielen einer Sicherung. Ein Schritt, der gerade läuft, wird fertig; die Oberfläche sagt das. Danach beginnt keiner mehr.

**Zurücknehmen** (`gc_undo`, `POST /requests/:id/undo`): Nach jedem Schritt merkt sich GateControl, wie die Stelle danach ist (`after`) und welcher Schritt zurückführt (`undo`). Zurückgenommen wird mit einer **eigenen Anfrage** (`undo_of`), in umgekehrter Reihenfolge.

- Hat seitdem jemand dieselbe Stelle geändert, geschieht nichts (`changed_since`). Stammt der Prüfwert von vor einem Update, das anders rechnet (bis 1.379), wird nach der alten Regel verglichen; passt es dann nicht, heißt es `cannot_compare`, denn auch das Update kann der Grund sein. Einmal zurückgenommen ist `undone`; eine abgelehnte Rücknahme darf noch einmal versucht werden.
- Nicht zurücknehmen lassen sich Schritte mit geheimen Werten und Funktionen ohne `undo` (`not_undoable`).
- Eine Anfrage ändert jede Stelle höchstens einmal (`same_target`): Der zweite Schritt träfe sonst auf einen Stand, den niemand gesehen hat.
- **Nimmt die Person selbst zurück** (`by_person`), geht das auch, wenn der Zugang aus, entfernt oder alles gestoppt ist, denn gerade dann will man aufräumen. Dafür zählt nur sie: Administrator, Besitzerin des Zugangs, nicht vom Rechner aus. Es fragt **immer**, auch wo Claude es allein dürfte,
  und geht nur über die Seite: `gc_undo` setzt es nie. So eine Anfrage meldet sich nicht am Handy, zählt nicht zu den offenen Anfragen und Ablehnungen von Claude und bleibt bei „Alles stoppen“ stehen.

**`undo`** kann wieder öffnen, was zu war. Die Stufe wird deshalb am Zustand **nach** der Rücknahme berechnet, wie bei jeder anderen Änderung.

Das Protokoll liegt in eigenen Tabellen. „Protokolle löschen“ in den Einstellungen leert es nicht.

## Eingang `/mcp` (Teil D)

`POST /mcp` am Verwaltungsnamen, ohne Sitzung. Aus dem Internet 404, geprüft in Caddy **und** in Node; Node vergleicht außerdem bei **jedem** Aufruf die Quelle mit der jetzigen VPN-Adresse des Geräts, nicht nur mit der
im Schlüssel gespeicherten. Die Quelle kommt aus Caddy: `trust proxy` muss `loopback` bleiben (`src/app.js`).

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

- `gc_change` wartet auf niemanden. Was ohne Rückfrage läuft, ist meist gleich fertig (höchstens 20 Sekunden), sonst kommt die Nummer der Anfrage.
- `gc_wait` antwortet nach höchstens **50 Sekunden** (`waiting`, `done`, `rejected`, `expired`, `changed`, `failed`, `needs_attention`, `canceled`); steht es noch auf `waiting`, fragt das Modell noch einmal. Bewusst ohne Strom und Fortschritt: So bleibt jede Antwort eine gewöhnliche, und kein Weg
  dazwischen muss Ströme können. Bricht die Verbindung ab, endet nur das Warten, nie die Anfrage. Höchstens 5 warten je Zugang.
- Nur die lesenden Werkzeuge und `gc_wait` tragen `readOnlyHint`. Einen so gekennzeichneten Aufruf kann Claude Code nach einem Abriss von selbst wiederholen. `request_key` ist Pflicht, damit auch ein wiederholtes `gc_change` nichts doppelt tut.
- Ergebnisse höchstens 40.000 Zeichen, mit Blättern, höchstens 5 Teile. Alle Teile stammen aus demselben Augenblick (`parts.js`: nur im Speicher, 3 Minuten, zwei Antworten je Zugang, beim Entzug weg; danach `part_gone`), und bei jedem steht, dass es fremde Daten sind. Über 50.000 legt Claude Code sie als Datei ab. Beschreibungen und `instructions` höchstens 4.096 Zeichen, das Wichtigste zuerst.
- Fehler in Parametern kommen als Ergebnis mit `isError`, damit das Modell sie berichtigen kann.
- **Nicht** über Rückfragen im Terminal bestätigen: Ein Hook kann sie beantworten.
- Die Aufgaben-Erweiterung (`io.modelcontextprotocol/tasks`) kann Claude Code ab 2.1.304. Sie kann `gc_wait` später ergänzen, Voraussetzung ist sie nicht.

## Oberfläche

„MCP-Zugang“ in den Einstellungen unter „Integrationen“ (`/settings/mcp`, `settings-mcp.js`): die Linux-Rechner mit Agent und offene Anfragen. Von dort und über „⋯“ beim Rechner unter „Peers / Clients“ geht es zur Seite des Rechners,
`/settings/mcp/computers/<id>` (`claude-code.njk`, `claude-code.js`), eine Seite des Kerns. Warten Anfragen, steht ihre Zahl bei „Einstellungen“ im Menü, und die Übersicht der Einstellungen nennt sie unter „Braucht deine Aufmerksamkeit“.

Die früheren Adressen (`/claude-code`, `/claude-code/<Nummer>`, `/claude-code/access/…`, `/peers/<id>/claude`) leiten weiter, `/portal/claude/<Nummer>` in Mitteilungen bleibt.

- Sie zeigt nur, was sich benutzen lässt: `stage.USABLE`. In E1 sind das „Nachsehen“ (Allein, Aus), „Ins Internet öffnen“ (Fragen, Aus) und „Geräte und Gateways“ (Allein, Fragen, Aus), mit F4 auch „Heimnetz“ (Allein, Fragen, Aus). **Alles andere speichert sie als „Aus“**, damit nichts zu gelten beginnt, was niemand gesehen hat.
  Zugänge aus D haben die neuen Bereiche deshalb auf „Aus“.
- **Eine Anfrage** hat eine eigene Seite, `/settings/mcp/requests/<Nummer>`: was sich ändert (Sätze von GateControl), Warnungen, getrennt davon die Begründung von Claude, „Mit Passkey bestätigen“, „Ablehnen“, Restzeit. Der Passkey wird sofort gefragt, der Knopf ist die Entscheidung; mit der 2FA-App kommt der gemeinsame Dialog.
  Danach steht dort, was daraus geworden ist. „Lieber mit Anmeldung davor“ kommt mit „Webadresse anlegen“ (E2).
- Vom Handy führt „Ansehen“ über `/portal/claude/<Nummer>` zur Anmeldung der Verwaltung und von dort auf die Seite. Unterwegs steht nichts über den Inhalt; die Ziele werden aus festen Teilen neu gebaut (`safeClaudeLink`, `portalNext`).
- **Persönliches** (`/settings/mcp/requests/<Nummer>` einer Anfrage `personal.look`): was Claude sieht, was dazu kommt, was nicht dabei ist, Begründung, „Wie lange?“. Was läuft, steht auf der Seite des Rechners mit Restzeit und „Beenden“.
- **Zugriff auf Zeit:** `/settings/mcp/access/<n>/start` schaltet ein, `/settings/mcp/access/<n>/changes` zeigt, was geändert ist und bleibt. Läuft die Zeit ab, während die Seite des Rechners offen ist, geht sie von selbst dorthin; später führt der Eintrag im Protokoll hin.
- Im Protokoll steht bei einer Änderung, wer sie erlaubt hat, und „Rückgängig“. Was nicht geschehen ist, steht dort nur mit seinem Titel.
- Ohne zweiten Faktor führt sie zu dessen Einrichtung (`/profile#passkeys`, `/profile#two-factor`), ein zu junger wird mit Datum genannt.
- Was eine Bestätigung braucht, sagt der Server (`confirm_required`); die Seite fragt dann mit dem gemeinsamen Dialog (`GCConfirm.run`) und schickt genau dasselbe noch einmal.
- Niemand kann sie einbetten: `frame-ancestors 'none'` und `X-Frame-Options: DENY`.
- Das Plugin „Fernzugriff“ verwaltet nichts. Es kann nur dorthin verlinken: `GC.openClaudeCode(peerId)`, aus der Nachricht zählt nur die geprüfte Nummer.
- Dazu `GET /api/v1/mcp/computers`, `GET /computers/:id` (Name, online, Version des Agenten) und `GET /accesses/:id/log` (je Stunde, was nachgesehen wurde, ohne Inhalt; dazu Änderungen am Zugang und der Not-Aus).

**Geprüft mit dem echten Claude Code** (2.1.358, Version `2026-07-28`, Modell durch einen Platzhalter ersetzt) und mit dem offiziellen SDK 1.32.3 (`2025-11-25`), jeweils direkt gegen `/mcp`, noch ohne den Agenten.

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

- Höchstens 20 gültige Schlüssel je Zugang; ein weiterer verdrängt den ältesten. Stören kann das nur, wer das Gerätetoken hat, und der Agent holt sich dann einen neuen.
- `gcm_`-Schlüssel gelten 15 Minuten, nur für `/mcp` und die Freigaben, nur von der VPN-Adresse des Rechners. Die übrige API nimmt sie nicht an: `requireAuth` kennt nur `gc_`.
- Der Agent hält sie im Speicher und gibt sie nicht an Claude Code weiter. Bei 401 holt er **einmal** einen neuen und wiederholt den Aufruf.
- Er reicht Anfragen und Ströme unverändert durch, wertet keine Werkzeuge aus und entscheidet nichts. Schließt Claude Code die Eingabe, bricht er offene HTTP-Anfragen ab.
- Er schickt bei allen Aufrufen `X-Client-Features: mcp` mit. Daran erkennt der Server einen Agenten, der `gatecontrol-agent mcp` kennt (`mcp_agents`, `services/mcp/agents.js`). Gemerkt wird es immer zusammen mit der Version (`middleware/appSays.js`: Push-Kanal, Plugin-Aufrufe, alle anderen). Fehlt es bei einer Version unter 1.4.0, sagt die Seite „Agent zu alt“, zeigt die eine Zeile, die ihn aktualisiert (`agentScript.agent()`, ohne https-Adresse den Link zum Paket), und wartet nicht. Ab 1.4.0 sagt sie, dass sich der Agent gerade neu meldet, und sieht alle 10 Sekunden nach. Erlaubt oder verboten wird danach nichts.
- Zwischen stdio und HTTP übersetzt er nur, was die Übertragungswege verlangen: Kopfzeilen aus dem Körper bilden, `notifications/cancelled` als Schließen des Stroms.

Die Befehle für Freigaben (`publish`, `unpublish`, `shares`) und ihre Endpunkte kommen als eigener Abschnitt mit dem Paket Freigaben; sie benutzen denselben Schlüssel.

**Grenze:** Der Server glaubt dem Agenten das Konto. root auf dem Rechner ist damit jedes Konto, und jedes Programm im selben Konto kann den Zugang mitbenutzen.

## Bedrohungen

| Angriff | Gegenmittel | Rest |
|---|---|---|
| versteckte Anweisung in Webseite, Paket, Gerätename, Protokoll | Stufen, Text der Bestätigung vom Server | im Zugriff auf Zeit wirksam bis zur Bremse |
| Claude liest Netzdaten und schickt sie weg | Schlüssel entfernt, persönliche Inhalte aus | Namen, Adressen und Netzaufbau sind lesbar |
| **Umweg über einen neuen Schlüssel:** Claude lässt sich einen API-Schlüssel mit `full-access` anlegen und ruft damit die normale API ohne Rückfragen auf (188 Funktionen) | Anlegen immer mit Bestätigung und deutlicher Warnung; der Schlüssel kommt nie ins Modell. `/api/v1/mcp` nimmt keine Schlüssel an | wer das bestätigt, gibt diese Rechte wirklich her |
| **Umweg über einen neuen Administrator:** Claude legt ein Konto an, meldet sich damit im Browser an, setzt Passkey und Passwort der Person zurück und bestätigt als sie | jeder Schritt braucht eine Bestätigung oder endet: Konto anlegen fragt immer, jede Änderung an der Anmeldung schaltet die Zugänge aus, ein neuer Faktor zählt erst nach 24 Stunden, Passwort genügt nie | ein bestätigter neuer Administrator hat dessen volle Rechte in der Oberfläche |
| angemeldeter Browser auf demselben Rechner, womöglich mit gespeichertem Passwort | Passkey oder Code nötig, neue Faktoren zählen hier erst nach 7 Tagen, Mitteilung bei neuem Faktor und beim Einschalten | wer die Mitteilungen eine Woche lang übersieht, ist nicht geschützt; andere Änderungen in dieser Sitzung gehen am Zugang vorbei. Rat: dort nicht als Administrator anmelden |
| „nur im VPN“ reicht nach außen: Der Rechner leitet Anfragen selbst weiter | – | nicht verhinderbar, er ist ein Rechner mit Internet |
| eine Webadresse unter derselben Hauptdomain wie GateControl gilt dem Browser als „gleiche Seite“, `SameSite` schützt dann nicht | CSRF-Token bei jeder Änderung, keine Freigabe über CORS; eine eigene Hauptdomain ist besser | – |
| eine Webadresse von Claude ahmt GateControl oder das Portal nach | feste Domain, Kennzeichnung, Passkeys gelten nur für den echten Namen | Unachtsamkeit bei Codes |
| Müdigkeit: viele kleine Anfragen | eine Mitteilung zugleich, Pausen, Höchstzahl der Schritte | wer immer „Ja“ drückt, hat keinen Schutz |
| Zustand ändert sich nach dem Zeigen | Vergleich direkt vor dem Schreiben | Wirkungen außerhalb, etwa DNS |
| zwei harmlose Schritte ergeben einen gefährlichen | Wirkung am Zustand danach | Verkettung über Bereiche |
| Programm im selben Konto | Zugang je Konto, Protokoll | nicht unterscheidbar |

## Quellen

MCP 2026-07-28: [Transport](https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/streamable-http), [Versionen](https://modelcontextprotocol.io/specification/2026-07-28/basic/versioning),
[Werkzeuge](https://modelcontextprotocol.io/specification/2026-07-28/server/tools). Claude Code: [MCP](https://code.claude.com/docs/en/mcp). Gelesen am 30.12.2026.
