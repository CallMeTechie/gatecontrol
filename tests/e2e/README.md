# Browser-Tests (tests/e2e)

Der Satz, der in der CI läuft: Anmeldung inklusive zweitem Faktor, Zonen-Seite,
Sicherheitsseite, Passkeys, Dashboard, Einstellungen, Benutzer, Portal, Benachrichtigungen, Support-Pakete und Logs & Monitoring. Gegen eine echte App mit einer frisch aufgebauten
Test-Datenbank, ohne Caddy und ohne WireGuard.

```
seed.js                 Migrationen + Fixtures (Zone mit 3 Hosts, 2 Gateways,
                        1 Client, 30 Tage Traffic, Ereignisse, Admin mit und
                        ohne zweiten Faktor) → e2e-fixtures.json
run.js                  Playwright-Treiber: meldet an, fährt die Szenarien,
                        schreibt Screenshots, druckt einen JSON-Bericht
scenarios/01-login.js   Anmeldung, falsches Passwort, TOTP-Zweitfaktor
scenarios/02-zones.js   /routes: Zonen, Suche/Typ-Filter, Domain-Einstellungen,
                        Host bearbeiten (Ziel-Port inline + Editor), Neuer Host,
                        Löschen (Zeile geht sofort; späte, fehlgeschlagene und
                        verlorene Antwort per page.route), 400 px
scenarios/03-security.js /security: Prüfungen gegen die API, hell/dunkel, 400 px
scenarios/04-passkey.js  Passkey registrieren, benutzernamenlos anmelden,
                        entfernen (virtueller Authenticator über CDP)
scenarios/05-dashboard.js /dashboard: Kacheln, Traffic-Diagramm (x-Achse,
                        Tooltip per Maus und Tastatur), Zeitraum übersteht
                        Poll und Neuladen, Tabelle, Aktivität + Filter, 390 px;
                        Karte „Updates“ in drei Zuständen (updates-mock.js,
                        page.route), linke/rechte Kante wie die Einstellungen
                        (gemessen bei 1920 und 1440 px), kein schwebendes Plus
                        bei 390 px, Anlege-Knöpfe im Kopf (?action=add)
scenarios/06-settings.js /settings: Bereiche (#bereich, alte Tab-Namen, ?tab=),
                        Suche, Speicherleiste (ändern, speichern, neu laden,
                        verwerfen, 400 mit Feldfehler, Rückfrage beim Wechsel),
                        Webhook-Dialog mit Ereignisauswahl, KI-Anbieter
                        (Anbieter-Karten, Einstellungen), hell/dunkel, 390 px
scenarios/07-users.js   /users: Liste + Filter, Zeile → Profil /users/:id, alter
                        Link ?user=&tab= landet im Profil, Tabs per Tastatur
                        und in der Adresse, Kopf-Aktionen (Bearbeiten, Gerät
                        hinzufügen → Zugangs-Assistent bis zum Code, Mehr →
                        Rolle), Zugang bearbeiten, Standortfreigabe,
                        Geräteseite mit Karte (Kacheln gestubbt) und
                        Brotkrumen zurück, Rückfrage beim Verwerfen, 390 px;
                        Einladung → Passwort → Anmeldung; Mitglied landet in
                        „Konto & Sicherheit“, Mitglieds-Navigation, Weiterleitungen
scenarios/08-portal.js  Portal: Einmal-Link der App → angemeldet, Tabs (URL,
                        Tastatur), „Gerät sperren“ fragt nach, 390 px;
                        gemeinsames Gerät: „Wer bist du?“ mit PIN, Person
                        wechseln, anonym; Benachrichtigungen: Portal-Link mit
                        Ziel (#mitteilungen), Glocke mit Zähler, Posteingang
                        (gelesen, alle gelesen), Themen-Schalter, Ruhezeiten,
                        Test je Gerät, 390 px. Eigener Browser, der den Portal-Host
                        auf 127.0.0.1 auflöst und den Identitäts-Header setzt
scenarios/09-notifications.js /notifications: Benachrichtigungszentrale mit
                        gemockter Admin-API (notify-mock.js, page.route): Reiter
                        (URL, Tastatur), Kennzahlen, Regel-Editor (speichert nur
                        die Änderung), Live-Präsenz, „Nachricht senden“,
                        Verlauf + Zustellprotokoll, Einstellungen, 404 ohne
                        Backend, Lizenzsperre, Verweis aus den Einstellungen, 400 px
scenarios/10-support-bundles.js /support-bundles: Support-Pakete aus dem Seed
                        (neu / angesehen), Filter Status + Gerät, Markierung in
                        der Peer-Liste, Peer-Dialog (offene Anforderung, Link zum
                        Viewer), Viewer mit allen Abschnitten ohne Geheimnisse
                        (inkl. Problembeschreibung + Diagnose des Diagnose-Assistenten),
                        Log-Filter + Suche, „angesehen“ (Badge), Löschen,
                        hell/dunkel, 400 px
scenarios/14-logs.js    /logs: Kennzahlen, Verlauf, Facetten mit Zählungen, Filter
                        in der Adresse, Eintrag mit „Zur selben Zeit“, Probleme,
                        Zugriffe, Export-Dialog mit Vorschau, Filter als
                        Bottom-Sheet, hell/dunkel, 390 px (GC_SERVER_LOG=on)
scenarios/15-security-settings.js /settings/ipsperre + /settings/routenschutz: Menü,
                        Speicherleiste mit Feldfehler, Sperren von Hand + Entsperren,
                        „Nie sperren“, Routen-Tabelle, „Ist Absicht“, Vorgabe, hell/dunkel, 390 px
scenarios/16-malware-scan.js /settings/virenscan: Reiter (Pfeiltasten), Testdatei, Speicherleiste
                        mit Feldfehler, Quarantäne aus seed.js (Details, „Trotzdem freigeben“,
                        „Löschen“), Verlauf, hell/dunkel, 390 px
scenarios/11-portal-start.js Portal-Start ohne Server: echtes portal.js auf einer
                        Minimalseite, Kacheln per page.route gezählt, Uhr von
                        Playwright: neue Kachel binnen einer Minute ohne Neuladen,
                        verschwundene Kachel geht, verborgene Seite / anderer Tab
                        fragt nichts, zurück → sofort (höchstens alle 15 s)
scenarios/12-plugin-viewport.js Plugin-Fenster ohne Server: echtes Frame-Dokument
                        (frame.js) + plugin-bridge.js, Kopf darüber, Fuß darunter:
                        GC.viewport / --gc-viewport-height = Platz ohne Scrollen,
                        neu bei Größenänderung, Banner darüber, Tab-Wechsel
scenarios/17-gateway-wizard.js /gateways: „Gateway hinzufügen“ – Wartekarten,
                        Assistent Pi (Feldprüfungen, Lizenzgrenze der echten API,
                        Anlage per page.route, gatecontrol-setup.zip im Browser gebaut
                        und entpackt), Live-Status, „Einrichtung fortsetzen“ →
                        Synology-Paket vom Server (entpackt), Peers-Hinweis,
                        Escape, hell/dunkel, 390 px
scenarios/18-gateway-edge.js /gateways: Reiter „Edge-Plugins“ und „MQTT“ der
                        Gateway-Ansicht – echte API: Reiter in der Adresse (Neuladen,
                        Pfeiltasten), Edge einschalten, MQTT-Konto mit Gerätevorlage
                        anlegen → Passwort genau einmal (danach nicht mehr im DOM),
                        sperren, neues Passwort, löschen; gemockte Flotte (page.route):
                        alle Zustände, RAM-Hinweis, Fähigkeiten-Dialog mit 409
                        caps_mismatch, Freigabe unsignierter Teile mit Bestätigungswort,
                        Protokoll (Filter, „Ältere laden“), TLS „Zertifikat fehlt“,
                        Kontentabelle, „Gateway zu alt“ mit Update-Knopf, hell/dunkel, 390 px
scenarios/19-gateway-net.js /gateways: Karte „Funktionen dieses Gateways“ und Reiter
                        „Netzwerk“/„Internet“ ohne Mocks – das Seed-Gateway bekommt in der
                        Test-DB ein bekanntes Token und meldet über die Gateway-API
                        (Heartbeat mit Hardware/USV, Netzwerk-Wächter, Internetqualität);
                        Schalter, USV-Dialog (falsche Adresse), Badge „2 neu“, Suche/Filter,
                        „Neues Gerät“ → „Ist meins“, Gerät bearbeiten (Anwesenheit nur mit
                        Besitzer), Verlauf 24 Std./7 Tage, Tabelle, Messplan → Config-Pull,
                        „Jetzt scannen“ ohne Gateway (502 erwartet), hell/dunkel, 390 px
scenarios/20-gateway-home.js /gateways: Reiter „DNS-Filter“ und „Zwischenspeicher“ und ihre
                        Zeilen in der Karte „Funktionen“ ohne Mocks – Heartbeat mit DNS-Filter,
                        Zwischenspeicher und USB-Datenträger, Netzwerk-Wächter, DNS-Statistik;
                        Filter einschalten, Profil „Kinder“ (Person aus der Auswahl, Liste,
                        Sichere Suche, Zeit Mo–Fr 21–07, Ausnahme) → Config-Pull mit den MACs,
                        „Router einstellen“ (FRITZ!Box/Speedport, Prüfung), Ausnahmen,
                        Weiterleitung (nur https), „Domain prüfen“ und „Leeren“ ohne Gateway
                        (502 erwartet), Zwischenspeicher mit USB-Vorschlag, hell/dunkel, 390 px
scenarios/21-gateway-pools.js /gateways mit Pools: /gateway-pools → /gateways, Flotte mit
                        Pool-Gruppe und „Einzelne Gateways“ samt Hinweiskarte, Gateway-Kopf
                        mit „Mehr“-Menü (Tastatur, Escape, übersteht den Poll), Übersicht in
                        neuer Reihenfolge, Reiter „Funktionen“, „Erkannte Geräte“ unter
                        „Netzwerk“, Pool-Seite (Reihenfolge per Knopf/Tastatur, „In den Pool
                        nehmen“, Zurückwechseln, Umzugsdialog), „Pool anlegen“ (gleiches Netz,
                        Vorschlag nach Gerät, Routen), „Pool auflösen“; Lizenz-Flag der Seite,
                        Flotte und Pool-API gemockt (page.route), hell/dunkel, 390 px
scenarios/22-gateway-print.js /gateways › Funktionen › „Geräte im Heimnetz“ ›
                        „Drucken & Scannen“: älteres Gateway ohne `print` („Gateway zu
                        alt – ab 1.24.0“, Schalter gesperrt), dann 1.24.0: einschalten
                        (echter PUT → features.print im Config-Pull), Gerätebericht des
                        Gateways → „Gefunden: …“, ≈ MB, Weg ins Plugin (Katalog),
                        Handbuch-Link; Drucker ohne PDF („ab 1.30.0“, „PDF … umwandeln“);
                        1.33.0: „Texterkennung“ und „Office-Dateien drucken“ (echte PUTs
                        → features.print.ocr/office, Größe des Dienstes, Compose-Datei,
                        „Office-Dateien gehen jetzt“), hell/dunkel, 390 px
scenarios/24-gateway-ai.js Lokale KI: Einstellungen › KI-Anbieter (Anbieterzeile
                        „Lokale KI · <Gateway>“, „Lokale KI einrichten“: Gateway mit RAM/
                        Kernen/GPU, Modelle mit „empfohlen/passt/nicht empfohlen“, echter
                        PUT → features.ai im Config-Pull, Download-Fortschritt mit
                        „Abbrechen“ – Live-Zustand des Gateways per page.route –, „Wofür die
                        lokale KI?“, Testen ohne Tunnel → „nicht erreichbar“), Gateway ›
                        Funktionen (Zeile „Lokale KI“, ≈ GB blau, Speicherbalken grün/blau,
                        Hinweise, Schalter aus → Config-Pull), hell/dunkel, 390 px
scenarios/25-gateway-cameras.js Kameras: Gateway › Funktionen › „Geräte im Heimnetz“ ›
                        „Kameras“ (zu alt – ab 1.28.0, echter PUT → features.cameras im
                        Config-Pull ohne Passwort, Zugangsdaten-Route, ≈ MB, Pi-3-B+-Hinweis
                        „höchstens 1 Kamera mit Bewegungserkennung“, Compose-Hinweis ohne
                        Dienst kameras, Weg ins Plugin „Tür & Kamera“), hell/dunkel, 390 px
scenarios/26-plugin-handbook.js Einstellungen › Plugins › <Plugin>: Reiter „Handbuch“ und
                        Einrichtungshinweise mit dem Test-Plugin handbook-demo (unsigniert,
                        echte Installation): Plakette „Handeln nötig“ in der Liste, Banner auf
                        allen Reitern, „Im Handbuch nachlesen“ → Reiter am Anker
                        (?tab=handbook#anker), Inhaltsverzeichnis, Deep Link, kein HTML des
                        Handbuchs, „Erledigt“, Dashboard-Hinweis, hell/dunkel, 390 px
scenarios/27-plugin-updates.js Einstellungen › Plugins › Updates: „Alle aktualisieren“ für
                        16 Plugins – echter Server: Katalog-Download mit eigenem Budget
                        (100 statt 15 des Upload-Limiters); Katalog und Installation per
                        page.route: Budget nach 11 erschöpft → Zeilen „fehlgeschlagen: …“,
                        Knopf zählt nur die bereiten, „Erneut versuchen“ bereitet nur die
                        fehlgeschlagenen neu vor, fehlgeschlagene Installation aus dem
                        fertigen Dialog wiederholen, „Schließen“ → alles aktuell, 390 px
scenarios/29-peers.js   /peers (docs/feature-peers-page.md): nur Geräte (?type=client,
                        Deep-Link auf ein Gateway → /gateways), Lizenzzeile, Kacheln ↔
                        Liste (bleibt nach Neuladen), Suche + Leerzustand, Filter in
                        der Adresse, „Weitere Filter“, Sammelleiste (Tag, Gruppe,
                        Deaktivieren, Löschen), Schalter „Aktiv“, Dialog ohne
                        Gateway-Hinweis; Gateway-Detail „Mehr“ › Verwalten (Name,
                        Proxy-Port, Verbindungsdaten → Assistent, Deaktivieren →
                        „Deaktivierte Gateways“ → Aktivieren, Entfernen mit IP);
                        Seitenleiste mit „Wartung“, untere Leiste, 390 px mit
                        Filter-Sheet. Eigene Geräte + Gateway in der DB, alles
                        andere für den Lauf aus (Community-Lizenz), danach zurück
scenarios/31-vpn-names.js „Namen im VPN“ (docs/feature-vpn-names.md): /dns leitet in die
                        Einstellungen, Menüpunkt weg, Karte ohne Lizenz gesperrt,
                        „Zustand der Namen“. Mit Lizenz in einer EIGENEN App
                        (app-licensed.js, eigener Prozess, eigenes Datenverzeichnis):
                        die vier Zustände der Karte (Standard, eigene Domain,
                        Kollision, Domain entfernt), Speicherleiste, dnsmasq.conf und
                        Hosts-Datei, Name auf Karte/Zeile mit Kopieren und Herkunft,
                        „Namen vergeben“, Dialogfeld (ungültig, reserviert, vergeben,
                        Ablehnung des Servers am Feld), Filter „veraltet“, Gateway
                        (Karte, Kopfzeile, „Mehr“), Hinweis in „Domain entfernen“,
                        390 px, dunkel
scenarios/36-vpn-cert.js „Zertifikat für die Namen“ (docs/feature-vpn-names.md): Karte
                        zwischen „Namen im VPN“ und „Zustand der Namen“, ohne Lizenz
                        gesperrt. Mit Lizenz in einer EIGENEN App mit einem Stub von
                        `caddy gc-dnstest` (GC_CADDY_BIN): ohne Domain, aus,
                        Einrichten (deSEC-Weiterleitung zuerst, netcup mit Hinweis),
                        Testen (fünf Schritte, Wartezeit übernehmen, Prüfeintrag
                        _acme-challenge.<zone>), Speichern, wird geholt, gültig,
                        Ändern/Abbrechen, Erneuern angehalten (geschwärzt), Erneut
                        versuchen, Ausschalten; kein Wert in Seite oder Antworten;
                        390 px, dunkel
scenarios/30-gateway-docs.js Gateway-Detail › „Mehr“ › „Versionen“ und „Handbuch“
                        (#gw/<id>/versions, …/handbook): Menü-Links, „Was ist neu?“ im Zustand
                        und in „zu alt“-Hinweisen, echte /releases ohne GitHub („nicht
                        verfügbar“ + GitHub-Link), Liste per page.route (feindliche Notiz nur
                        als Text, „Installiert“, „Neuer“, „Neueste“, Hinweis „3 Versionen
                        neuer“), Markierung folgt der gemeldeten Version, Brotkrume zum Gateway
                        und zur Übersicht, Hinweis bei altem Stand; Handbuch Kapitel 3–7
                        (Inhaltsverzeichnis, Anker in der Adresse, kein HTML), unbekanntes
                        Gateway → Übersicht, hell/dunkel, 390 px
scenarios/32-portal-places.js Portal „Mein Profil › Meine Orte“ (#orte): Karte über das
                        Kachel-Relay (Kacheln per page.route, kein Aufruf bei OpenStreetMap),
                        Klick auf die Karte → neuer Ort mit Punkt, „Speichern“ erst mit
                        Name, Symbol und Radius, Liste und Karte, Löschen fragt nach,
                        390 px
scenarios/35-route-targets.js Domains / Routen: Ziele und Zeilenaktionen, eigene lizenzierte
                        App (TCP/UDP, Pools): Eintrags-Editor mit Gruppen Gateways /
                        Gateway-Pools, Wechsel Gateway → Pool → Gateway (nur ein Ziel
                        gespeichert), gelöschtes Gateway (Hinweis, 400 TARGET_REQUIRED am
                        Feld, neues Gateway speichert), UDP hinter Gateway (API 400
                        UDP_VIA_GATEWAY, UDP gesperrt in Editor / „Weiterleitung
                        hinzufügen“ / „Neuer Host“, älterer Eintrag „wirkt nicht“),
                        verlorene Antwort nach Anlegen (page.route: Liste neu geladen,
                        Formular zu, Hinweis statt Fehler, nichts doppelt), Zeilenmenü
                        beim Scrollen, Löschen mit 202 „wird noch übernommen“ und
                        Routen-Ereignis „failed“
scenarios/34-plugin-dialog-dim.js Plugin-Dialog höher als das Fenster: Fixture-Plugin
                        dialog-demo (unsigniert installiert, am Ende entfernt). Gescrollt
                        liegt der Rahmen unter der Kopfzeile: die Abdunklung spart den
                        Rahmen nur unterhalb der Kopfzeile / oberhalb der unteren
                        Navigation aus (kein heller Streifen); GC.viewport ohne den
                        min-height-Füller von .app, ein daran gehaltener Dialog passt
                        ins Fenster; Thema auch bei spät geladenem plugin-bridge.js;
                        1440 / 390 px, hell/dunkel
scenarios/37-plugin-targets.js Einstellungen › Plugins › <Plugin> › Einstellungen: Karte
                        „Zugriffsziele“ mit dem Test-Plugin hello unter drei ids
                        (unsigniert, am Ende entfernt): ohne assignTargets das Formular
                        wie bisher; mit assignTargets keine Ziele auf der Karte (kein
                        Formular, keine Liste) – nur der Schalter „Geräte im lokalen
                        Netz suchen“ bleibt; ohne localDiscovery keine Karte; 390 px
scenarios/38-gateway-dhcp.js Gateway › „Notleitung & DHCP“ › Karte „DHCP“ ohne Mocks
                        (Heartbeat, Netzwerk-Wächter, Ereignisse und Leases über die
                        Gateway-API): Assistent Schritt 1 ohne feste Adresse (Anleitung
                        DSM zuerst, API 409 no_static), Bereich mit Vorschlag,
                        Reservierungen aus dem Netzwerk-Wächter samt Gast, vorbereiten
                        (Config-Pull mode prepare, Heimrouter gesehen), Heimrouter aus
                        (mode on), „DHCP läuft“ mit Lease-Liste, Rückfall-Dialog →
                        features.dhcp weg, hell/dunkel, 390 px
scenarios/39-gateway-dhcp-ha.js „DHCP“ › Ausfallschutz ohne Mocks (zwei Seed-Gateways in
                        einem Pool = ein Heimnetz): Selbsttest-Zeile „DHCP-Ausfallschutz“,
                        standby wählen, Zertifikate über die Gateway-API, Config-Pull
                        (primary fertig, standby erst nach dem primary), „Ausfallschutz
                        aktiv“ statt der Warnung, Karte des standby, primary weg →
                        „Adressvergabe übernommen von …“ und die Warnung zurück,
                        hell/dunkel, 390 px
scenarios/40-gateway-house.js „Haus-Failover“ ohne Mocks (zwei Seed-Gateways in einem
                        Pool, DHCP und Notleitung gesetzt): Karte aktiv statt grau,
                        Router-Adresse im DHCP-Bereich abgelehnt, Vorschlag, Haupt-
                        gateway und Reserve, Geräte (Gast ausgeblendet, Fernseher
                        „nicht empfohlen“), Checkliste, Einschalten → Config-Pull
                        (Priorität 150/100, gleiches Kennwort, dhcp.house), Kennwort
                        nicht auf der Seite, wer die Adresse hält, „über LTE“ mit
                        Meldung, Halter weg → „Router-Adresse gewechselt“, Rückfall
                        (DHCP nennt den Heimrouter, Adresse bleibt), hell/dunkel, 390 px
scenarios/41-gateway-house-lb.js „Lastverteilung (zwei Router-Adressen)“ ohne Mocks (Haus-
                        Failover über die Admin-API an): Abschnitt angeboten, Adresse B
                        im DHCP-Bereich und = A abgelehnt, Vorschlag, Schalter →
                        Config-Pull (gekreuzte Prioritäten, gleiche VRID für B,
                        Option 3 je Gerät), Vorschlag abwechselnd, Gerät umstellen –
                        die ungespeicherte Wahl übersteht ein Neuzeichnen –, Halter A/B
                        aus den Heartbeats, „ein Gateway hält beide“ mit Meldung
                        „Adresse B übernommen von …“, „wieder bei …“, Rückfall (DHCP
                        alle auf A, B bleibt), hell/dunkel, 390 px
scenarios/42-gateway-ssh.js „Fernwartung per SSH“ ohne Mocks: Einstellungen (aus →
                        erlauben → „Jetzt erzeugen“, nur Fingerprint und öffentliche
                        Zeile), Karte im Tab „Funktionen“ (Schalter, Config-Pull,
                        Host-Key aus dem Heartbeat), „Terminal öffnen“ mit falscher und
                        richtiger Bestätigung → Terminal-Seite des Kerns, Synology mit
                        Zeile zum Kopieren, Pi-Assistent Schritt 2 (Standard „Kein SSH“),
                        Erneuern → Abschließen → Widerrufen, hell/dunkel, 390 px
scenarios/44-assistant.js KI-Assistent: eigene App (app-assistant.js) mit Attrappe des
                        Serverteils laut Vertrag (assistant-mock.js, echte Live-Ereignisse):
                        aus = nichts auf der Seite und keine Anfrage, Griff und Knopf, Seite
                        wechseln während eines Laufs (kein Sprung der Breite), zwei Tabs,
                        abbrechen, verlorene Antwort, alle Fehlerfälle, Limit, kein Schlüssel,
                        Sitzung abgelaufen, 404, feindliche Antwort nur als Text, „Das wurde
                        gesendet“, Anbieter/Modell/Effort, Einstellungen, zwölf Seiten neben
                        der Leiste bei 1440, 1280 und 1024 px, Mitglied, hell/dunkel, 390 px
scenarios/46-assistant-watch.js KI-Assistent, Stufe 3: Beobachtungen, Aufträge, Wochenbericht gegen
                        dieselbe Attrappe (assistant-watch-mock.js): ohne Stufe 3 oder mit allem auf „Aus“ wie
                        Stufe 2; Zahl am Knopf, Leiste öffnet sich nie von selbst; Beobachtung mit Belegen,
                        Plan und „Bist du es?“, „Was wurde gesendet?“, Stummschalten mit Stand (`rev`);
                        Auftrag nur per Knopf; Adressen aus Mitteilungen; Störungen; Einstellungen, 390 px
scenarios/45-assistant-plans.js KI-Assistent, Stufe 2: Pläne gegen dieselbe Attrappe
                        (assistant-plans-mock.js): ohne Pläne alles wie Stufe 1; Plan in der
                        Leiste, ganz / nur die ersten Schritte / Rest, anhalten, rückgängig,
                        Fehlschlag, neu vorlegen, „Anders, bitte …“; nur der Klick gibt frei
                        (Chattext, Enter, Link, Skript nicht), Doppelklick einmal, geänderter
                        Plan, verlorene Antwort, feindliche Namen; /approvals mit „Bist du es?“
                        (Passwort, Code, Passkey), Reiter, Ablauf; Bereiche, Grenzen, Not-Aus;
                        Englisch, hell/dunkel, 1280 und 390 px
scenarios/43-gateway-radio-diag.js „Zigbee-Diagnose“ im Reiter „Funk“: älteres Gateway
                        („braucht Gateway 1.67.0“), dann 1.67.0 mit radio-diag/radio-channel,
                        Antworten der Server-API per page.route: Note mit Kennzahlen,
                        Befunde (Rot zuerst, Empfehlung, „Kette öffnen“), Raumansicht,
                        Geräteliste mit Filter und 7-Tage-Verlauf, Kanäle 11–26 mit WLAN,
                        Störquellen; Kanalwechsel gesperrt bei scharfem Hausalarm, Planen
                        (Häkchen, 03:00 → geplant → abgebrochen), Jetzt → Fortschritt →
                        Nachkontrolle („Neu koppeln …“, „Zurück auf Kanal 15“);
                        zigbee2mqtt: Netzwerkkarte nach LQI, nur Empfehlung; hell/dunkel, 390 px
```

## Ablauf

```bash
export NODE_ENV=test
export GC_DATA_DIR=/tmp/gc-e2e GC_DB_PATH=/tmp/gc-e2e/gatecontrol.db
export GC_CADDY_DATA_DIR=$GC_DATA_DIR/caddy GC_BACKUP_DIR=$GC_DATA_DIR/backups
export GC_DNS_HOSTS_FILE=$GC_DATA_DIR/dns/peers.hosts GC_SUPPORT_BUNDLE_DIR=$GC_DATA_DIR/support
export GC_ADMIN_USER=e2e_admin GC_ADMIN_PASSWORD='E2eTest!Pass123'
# Hostname statt IP: das Passkey-Szenario läuft gegen GC_BASE_URL (WebAuthn
# lehnt IP-Adressen als RP-ID ab), die übrigen gegen BASE.
export GC_BASE_URL=http://localhost:3000 BASE=http://127.0.0.1:3000
# EIN Schlüsselpaar für Seed UND App: das TOTP-Geheimnis des Fixture-Benutzers
# wird mit GC_ENCRYPTION_KEY verschlüsselt abgelegt. Zwei verschiedene
# Schlüssel und der zweite Faktor schlägt fehl, ohne dass es danach aussieht.
export GC_SECRET=$(openssl rand -hex 32) GC_ENCRYPTION_KEY=$(openssl rand -hex 32)

node tests/e2e/seed.js
node src/server.js &
node tests/e2e/run.js all          # oder: login zones security passkey dashboard settings users portal notifications support logs
```

`run.js` braucht `playwright` im Modulpfad. Das Projekt hängt **nicht** davon
ab (package.json/package-lock bleiben unverändert); in der CI kommt es aus dem
Job-Container `mcr.microsoft.com/playwright:v1.63.0-noble` plus
`npm install --no-save --no-package-lock playwright@1.63.0`. Lokal geht auch:

```bash
docker run --rm --network container:<app-container> \
  -v "$PWD":/app:ro -v "$PWD/node_modules":/app/node_modules:ro -v /tmp/gc-e2e:/data \
  -e BASE=http://127.0.0.1:3000 -e GC_DATA_DIR=/data -w /app \
  mcr.microsoft.com/playwright:v1.63.0-noble node tests/e2e/run.js all
```

Ein Szenario ist eine Datei in `scenarios/`, die `(ctx) => ({ name: async
(page) => … })` exportiert. `ctx` bringt `BASE`, `FIXTURES`, `step`, `login`,
`api`, `visible`, `waitIdle`, `shot`, `allow`, `loadFresh`, `navLog`. Der Lauf endet mit Exit 1,
sobald ein Schritt fehlschlägt oder die Seite einen Konsolenfehler, einen
Skriptfehler, eine Antwort ≥ 400 oder eine Anfrage an die Schrift-Hosts von
Google (fonts.googleapis.com, fonts.gstatic.com) erzeugt hat — die Webfonts
liefert die App selbst aus (`public/fonts/`); erwartete Antworten trägt das
Szenario mit `allow(...)` wieder aus.

Nicht gezählt (nur als `note` gedruckt und als Warnung annotiert) wird genau
ein Fall: ein Netzfehler (`net::ERR_…`) einer Ressource auf einem anderen Host
als der App, wenn die Verbindung des Runners dorthin abreißt. Eine Antwort
≥ 400 eines fremden Hosts und jeder Netzfehler der App selbst (127.0.0.1,
localhost) zählen weiter (`page-problems.js`).

`loadFresh(page, url)` lädt eine Adresse frisch (erst `about:blank`, dann die
Adresse). Nicht `page.goto(<offene Seite>#hash)` und dann `page.reload()`: ändert
die Seite gerade selbst ihre Adresse (`replaceState`), kann Chromium für das
Neuladen die Adresse ohne Hash behalten (`tests/e2e_scenarios_navigation.test.js`).

`navLog(page)` liefert, mit welcher Adresse das Dokument geladen wurde und wer
sie seitdem geändert hat (Hash-Wechsel, `pushState`/`replaceState` mit der
aufrufenden Skriptzeile) — für die Info eines fehlgeschlagenen Schritts.

`47-assistant-setup.js` (`assistantsetup`) läuft gegen den **echten** Serverteil des
KI-Assistenten: `app-setup.js` startet die App mit einem erfundenen Anbieter, einem
Gateway, das auf Wunsch Ports beantwortet, und einem Webserver, der jede
Konfiguration annimmt.

`49-assistant-publish.js` (`assistantpublish`) ebenso: eine Webadresse mit Anmeldung ins Internet. Der Webserver darin
(`tests/helpers/webServer.js`) antwortet nach der Konfiguration, die GateControl wirklich erzeugt.

`50-assistant-phone.js` (`assistantphone`) ebenso: das Handy einer Person, auch auf dem Handy selbst und als iPhone. Das Handy ist ein
einfacher Aufruf (`phone`, `connected` in `app-setup.js`), eine echte App läuft nicht.

`51-child-notice.js` (`childnotice`) gegen dieselbe App: ein Kind hat zu Hause Zeiten, auf seinem VPN-Gerät gelten sie nicht. Dashboard,
„Sicherheit“ und „Gerät hinzufügen“.

`52-new-device.js` (`newdevice`) gegen dieselbe App: Mitteilungen im Portal, wenn ein Gerät auf den Namen einer Person dazukommt.

`53-cursor.js` (`cursor`): der Zeiger springt in Dialogen nicht aus dem Feld, in dem schon jemand tippt, auch nicht auf einem langsamen Rechner.

`55-linux-pair.js` (`linuxpair`) mit eigener App: ein Linux-Rechner zeigt einen Code, die Seite „Rechner verbinden“ nimmt ihn auf oder lehnt ab.
Den Rechner spielt der Test.

`48-terminal-copy.js` (`terminalcopy`) braucht keine App: `term-app.js` liefert die echte
Terminal-Seite mit ihrer CSP und spricht `gc-term.v1`; `term-fullscreen.js` ist ein
Vollbildprogramm, das die Maus auswertet und ständig neu zeichnet – in einem Pseudoterminal
(`script`) und, wo tmux installiert ist, auch darin.

`49-ssh-files.js` (`sshfiles`) braucht ebenfalls keine App: `files-app.js` liefert die echten Seiten (Dateien allein und
neben dem Terminal) mit den echten Anfragen, einer ssh2-Verbindung und dem `sftp-server` von OpenSSH in einem
Temp-Ordner. Was ein Systemordner, ein fehlender Papierkorb oder ein gesperrter Ordner antwortet, gibt das Szenario
selbst (`page.route`): Kein Test schickt eine Löschanfrage für einen echten Systemordner ab.
`54-ssh-files-admin.js` (`sshfilesadmin`) nimmt dieselbe App mit einem Skript, das sudo spielt. Es gibt keine anderen Rechte.
`61-ssh-files-copy.js` (`sshfilescopy`) prüft mit derselben App Kopieren und Verschieben, `62-ssh-files-text.js` (`sshfilestext`) das
Bearbeiten von Textdateien, `63-ssh-files-pictures.js` (`sshfilespictures`) das Ansehen von Bildern,
`64-ssh-files-zip.js` (`sshfileszip`) das Herunterladen als ZIP (liest es mit Python zurück),
`65-ssh-files-find.js` (`sshfilesfind`) die Suche, `66-ssh-files-rights.js` (`sshfilesrights`) die Rechte,
`67-ssh-files-path.js` (`sshfilespath`) das Einfügen eines Pfads ins Terminal.

`63-device-access.js` (`deviceaccess`) prüft, was gefragt wird und gilt, wenn ein Gerät, ein Zugang, ein Konto oder eine Person endet.
`68-empty-list.js` (`emptylist`) prüft, dass eine leere Zugriffsliste im Dashboard und vor dem Löschen des letzten Geräts genannt wird.

`56-claude-code.js` (`claudecode`) mit eigener App: der Zugang für Claude Code an einem Rechner, von der Einrichtung des Passkeys
über das Verbinden bis zum Protokoll. Den Agenten und Claude Code spielt der Test mit echten Aufrufen an `/mcp`.

## Was hier absichtlich nicht geprüft wird

* **Beschriftungen.** Texte ändern sich (Strang W1 der Welle 2 arbeitet
  gerade daran). Die Szenarien prüfen Auswahlpfade, `data-`-Attribute und
  API-Antworten.
* **Stylesheets.** Welche CSS-Dateien eine Seite lädt, ist hier egal (Strang
  W2 führt sie zusammen). Geprüft wird die Darstellung: rendert die Seite,
  läuft sie bei 400 px nicht über.
* **Echte Daten.** Die grösseren Szenarien des Maintainers (Zonen mit der
  Produktionsdatenbank, TLS-Bestand, WAF, `pages`-Screenshots) laufen
  weiterhin ausserhalb des Repos — sie brauchen eine Kopie der
  Produktionsdatenbank und können in der CI nicht laufen.

## Lizenz

Die App startet in der CI ohne Lizenz, also mit der Community-Ausstattung.
Alles, was zum Anlegen eine Pro-Funktion braucht, macht `seed.js` — dort wirkt
`license._overrideForTest`, weil es derselbe Prozess ist. Die Szenarien lesen
danach und kommen ohne aus. Ein neues Szenario, das schreibt, muss das
berücksichtigen (oder das Seed erweitern).

Muss ein Szenario eine Pro-Funktion der Oberfläche selbst sehen, startet es eine
eigene App mit `tests/e2e/app-licensed.js` (eigener Prozess, eigenes leeres
Datenverzeichnis, eigener Port; `E2E_FEATURES=internal_dns,vpn_peers=-1`) und
beendet sie wieder — so macht es `31-vpn-names.js`. Die App der CI bleibt dabei
unverändert bei der Community-Ausstattung.
