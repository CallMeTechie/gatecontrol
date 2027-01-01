# 5. Funktionen der Heim-Gateways

[← Edge-Plugins und Smart Home](04-edge-und-smart-home.md) · [Inhaltsverzeichnis](README.md) · [Weiter: Bestehendes Gateway aktualisieren →](06-gateway-aktualisieren.md)

Ein Gateway kann mehr als nur den Tunnel. Alle Funktionen findest du so:

1. „Geräte“ → „Gateways“ → auf dein Gateway klicken.
2. Reiter „Funktionen“ (die Zahl daneben sagt, wie viele an sind).

Dort schaltest du jede Funktion ein oder aus, nach Bereichen geordnet
(„Heimnetz im Blick“, „Geräte im Heimnetz“, „Für das ganze Heimnetz“,
„Internet & Strom“, „Erweiterungen“, „System“). Oben steht, wie viel Speicher das Gateway mit
den eingeschalteten Funktionen ungefähr braucht. Die Übersicht des Gateways
zeigt in der Karte „Funktionen“ nur, was an und was aus ist; „Verwalten“
führt in den Reiter. Reiter einer ausgeschalteten Funktion stehen blass mit
„· aus“ da und lassen sich trotzdem öffnen.

Schon in der Liste der Gateways siehst du, was an ist: Unten auf jeder Karte
stehen die eingeschalteten Funktionen als kleine Chips („Drucken & Scannen“,
„Kameras“, „Funk“ …). Sind es mehr als drei, steht dahinter „+3“ – ein Klick
darauf öffnet den Reiter „Funktionen“ dieses Gateways.

Gateway-Pools (mehrere Gateways im selben Netz, die füreinander einspringen)
findest du ebenfalls unter „Gateways“: als eigene Gruppe in der Liste, mit
„Pool anlegen“ oben rechts und „Pool öffnen“ für die Einstellungen. Eine
eigene Seite „Gateway-Pools“ im Menü gibt es nicht mehr.

Im Pool prüft die Reserve laufend, ob sie die Ziele im Heimnetz erreicht –
für die Routen des Pools und auch für Routen, die fest an einem Gateway des
Pools hängen (sie springen bei einem Ausfall mit um). Auf der Pool-Seite steht
das Ergebnis an jeder dieser Routen: „… erreicht das Ziel“ oder „… erreicht
das Ziel nicht“. So siehst du vor einem Ausfall, ob die Reserve die Route
übernehmen könnte.

Dieselbe Prüfung gilt für **jedes** Gateway im Pool, auch für das, das gerade
arbeitet. Erreicht eines ein Ziel nicht, steht an ihm „erreicht nicht alle
Ziele“ – bei der Reserve „Reserve erreicht nicht alle Ziele“, beim aktiven
Gateway „arbeitet gerade, erreicht nicht alle Ziele“. Unter „Erreichbarkeit
geprüft“ nennt die Pool-Seite, welches Gateway welches Ziel nicht erreicht.
**Nicht mitgezählt** werden Routen, die du ausgeschaltet hast (sie stehen in
der Liste mit „ausgeschaltet“), und Routen mit „Nur bei Bedarf“ (das Ziel
läuft absichtlich nicht dauerhaft, etwa ein PC mit Wake-on-LAN). Solche Ziele
lösen weder „erreicht nicht alle Ziele“ noch „teilweise geschützt“ aus.

Dafür bekommt die Reserve auch die TCP-Routen ihres Partners und öffnet
deren Listen-Ports. Gelingt das nicht (etwa weil der Port auf ihrem Gerät
schon belegt ist), zeigt sie „degradiert“ und nennt im „Zustand“ Route, Port
und Grund – siehe [FAQ](07-faq.md#gateway-degradiert).

### Host anlegen: ein Gerät im Heimnetz unter einer Domain erreichbar machen

Damit ein Server, ein NAS oder ein anderes Gerät im Heimnetz unter einem Namen
wie `nas.example.com` erreichbar ist, legst du einen Host mit mindestens einer
Weiterleitung (Route) an. Das Heimnetz braucht dafür ein Gateway.

1. „Dienste“ → „Domains / Routen“. Fehlt die Domain noch: „Domain hinzufügen“.
   Ihr DNS (A-Record) muss auf den GateControl-Server zeigen.
2. „Neuer Host“ → „Adresse“: Name (Subdomain) eintragen und Domain wählen. Das
   Ziel, also das Gateway, kommt von der Domain.
3. „Gerät im LAN“: die LAN-Adresse des Geräts eintragen oder „Im LAN suchen“.
   Das Gerät sollte im Router immer dieselbe Adresse bekommen.
4. „Weiterleitungen“: Typ und „Port am Ziel“ wählen. Für eine Weboberfläche ist
   das HTTPS mit dem Port, auf dem sie im Heimnetz läuft. „Backend HTTPS“ nur,
   wenn das Gerät dort selbst HTTPS spricht.
5. „Zugriff“: aus dem Internet erreichbar oder nur im VPN. Rechts siehst du
   vorher, ob DNS, Gateway und Zertifikat passen.
6. „Host anlegen“. Das Zertifikat holt der Server von selbst.

WAF, Anmeldung und mehr stellst du danach je Weiterleitung unter „Optionen“ ein.

Willst du das Gerät außerdem bedienen (SSH, Desktop), ist das ein eigener
Schritt im Plugin „Fernzugriff“: Eine Weiterleitung ist dafür nicht nötig. Bei
einem Linux-Rechner geht es dort über „Gerät hinzufügen“ › „Linux-Gerät mit
Agent“.

### Routen über ein Gateway oder einen Pool

Unter „Domains / Routen“ öffnet „Optionen“ an einem Eintrag den Editor. Hat
der Eintrag ein eigenes Ziel (nicht das der Domain), wählst du bei „Ziel-Typ:
Home Gateway (LAN)“ im Feld „Gateway“ entweder ein einzelnes Gateway oder –
in der zweiten Gruppe „Gateway-Pools“ – einen Pool. Ein Wechsel zwischen
Gateway und Pool löst das alte
Ziel ganz: Der Eintrag hängt danach nur noch am neuen.

Wurde das Gateway eines Eintrags gelöscht, steht im Editor „Das bisherige
Gateway gibt es nicht mehr …“, und das Feld ist leer. Wähle ein neues Gateway
oder einen Pool – ohne Ziel lässt sich der Eintrag nicht speichern; die
Meldung erscheint dann direkt am Feld.

**UDP über ein Gateway.** Ab Gateway-Version 1.40.0 leitet das Gateway auch
UDP weiter – etwa für einen DNS-Server, einen Spieleserver oder VoIP im
Heimnetz. GateControl erkennt das selbst: Das Gateway meldet die Fähigkeit mit
jedem Lebenszeichen. Bei einem Pool übernehmen nur die Gateways den
UDP-Eintrag, die UDP können; im Failover springt ein UDP-Eintrag also nur auf
ein solches Gateway.

Kann das gewählte Gateway noch kein UDP (oder kein Gateway des Pools), lehnt
GateControl das Speichern ab: „Gateway aktualisieren (ab Version 1.40.0)“. Für
neue Einträge eines Hosts ist „UDP“ dann nicht wählbar. Ältere UDP-Einträge
hinter einem solchen Gateway bleiben stehen und tragen in der Liste „wirkt
noch nicht“. Aktualisiere das Gateway ([Kapitel 6](06-gateway-aktualisieren.md)) – danach
funktionieren sie ohne weiteren Schritt, das Gateway holt sie sich beim
nächsten Abgleich. Broadcast und Multicast (z. B. die Suche nach Spielen oder
Geräten im LAN, mDNS, SSDP) gehen über eine UDP-Route nicht.

Beim Löschen eines Eintrags – oder mit „Host löschen“ eines ganzen Hosts mit
allen Einträgen – verschwindet die Zeile sofort. Braucht Caddy länger als ein
paar Sekunden für die Übernahme, meldet die Seite „gelöscht – die Änderung
wird noch übernommen“; klappt die Übernahme nicht, kommen der Eintrag bzw. der
Host mit allen Einträgen und einem Hinweis zurück. Wie lange die Seite auf Caddy wartet,
stellt `GC_CADDY_ANSWER_BUDGET_MS` ein (Standard 3000, `0` = immer warten).

Wo die Gateways stehen („Zuhause“, „Büro“ …), ordnest du mit „Standorte“ oben
auf derselben Seite. Sobald es einen Standort gibt, ist die Liste nach
Standorten gruppiert; „Gruppieren nach: Standorte | Pools“ wechselt zur
Ansicht nach Pools. Mehr in [Kapitel 3.6](03-gateway-einrichten.md#36-standorte).

Allgemeine Voraussetzungen:

- Netzwerk-Wächter, Internetqualität, Anwesenheit und USV brauchen
  Gateway-Version **1.21.0** oder neuer, DNS-Filter und Zwischenspeicher **1.22.0**,
  Drucken & Scannen **1.24.0** (PDF an Drucker ohne PDF **1.30.0**, Texterkennung und
  Office-Dateien **1.33.0**), Funk **1.25.0** (zigbee2mqtt, Thread und Sensor-Schlüssel: ein Gateway nach 1.31.0), Lokale KI **1.26.0**, Kameras **1.28.0**.
  Ist das Gateway älter, steht das im Reiter; aktualisiere es dann ([Kapitel 6](06-gateway-aktualisieren.md)).
- Das Gateway steht im Heimnetz im **Host-Netzwerkmodus** (Standard beim Pi,
  beim Synology-Paket und bei Linux mit „Host (empfohlen)“).
- Die **Zeitzone** kommt vom Server (siehe [Kapitel 2.5](02-server-einrichten.md#25-die-werte-in-der-env-die-du-wirklich-brauchst)).
  In der Karte steht bei „Ortszeit“, welche gilt. Steht dort „Der Server läuft
  in UTC“, fehlt `TZ` in der `.env` des Servers.

## Netzwerk-Wächter

**Wofür:** Findet alle Geräte im Heimnetz, meldet neue Geräte und prüft
einmal täglich nachts offene Ports.

**Einschalten:** In der Karte „Netzwerk-Wächter“ (ab Version 1.21.0 standardmäßig an).
„Offene Ports prüfen“ kannst du einzeln abschalten. Die Geräte siehst du im Reiter „Netzwerk“.

**Prüfen:** Im Reiter „Netzwerk“ erscheinen deine Geräte.

**Gäste:** Das Handy eines Freundes, der regelmäßig zu Besuch ist und ins WLAN
darf, ordnest du unter „Gehört zu“ als **„Gast (Besuch)“** zu und bestätigst
es mit „Als Gast bestätigen“. Ein Gast gilt als bekannt: keine Mitteilung
„Neues Gerät“, nicht „Im Blick“. Er gehört aber niemandem im Haushalt, zählt
nicht für die Familie-Anwesenheit und wird im WLAN-Wächter nicht zum Überwachen
vorgeschlagen (dort steht er mit „Gast“ am Ende, nicht angehakt – anhaken kannst
du ihn trotzdem). In der Geräteliste trägt er das Abzeichen „Gast“, der Filter
„Gäste“ zeigt nur sie. Über „Bearbeiten“ machst du ihn jederzeit wieder zu
einem Gerät des Haushalts, einer Person oder zu „Im Blick“. Hat das Handy eine
zufällige (private) Adresse, kann es sie gelegentlich wechseln – dann erscheint
der Gast erneut als neues Gerät.

## Internetqualität

**Wofür:** Misst jede Minute Ping und Verlust, nach Plan die Geschwindigkeit,
und erkennt Ausfälle mit Ursache.

**Einschalten:** In der Karte „Internetqualität“ (standardmäßig an). Im Reiter
„Internet“ stellst du bei „Geschwindigkeit messen“ ein: „nie automatisch“,
„4× täglich“ oder „stündlich“. Stündlich braucht viel Datenvolumen.

**Datenvolumen:** Je Gateway sind höchstens 12 GB Messvolumen in 24 Stunden
erlaubt. Das Gateway merkt sich seinen Verbrauch selbst (Gateway ab der Fassung
mit dem Tagesbudget) – er geht also weder bei einem Neustart des Gateways noch
bei einem Update des Servers verloren. Ist das Budget aufgebraucht, steht in
der Karte „Geschwindigkeit“, ab wann wieder gemessen wird. Bei „stündlich“
wird jede Messung auf rund 200 MB je Richtung gekürzt – Download **und**
Upload; an schnellen Anschlüssen ist sie dadurch etwas ungenauer.

**Prüfen:** Im Reiter „Internet“ erscheinen Messwerte.

## Anwesenheit

**Wofür:** Erkennt zugeordnete Handys im WLAN für die Familie-Anwesenheit.

**Einschalten:** In der Karte „Anwesenheit“ (standardmäßig an). Sie braucht den
Netzwerk-Wächter. Sie wirkt nur für Personen, die im Familie-Portal selbst „Über
mein Handy im WLAN“ einschalten.

**Prüfen:** Die Person erscheint als zu Hause, wenn ihr Handy im WLAN ist.

## USV-Status

**Wofür:** Liest den Zustand einer USV (Netzbetrieb, auf Akku, Restlaufzeit)
über einen NUT-Server, zum Beispiel von der Synology.

**Einschalten:**

1. Auf der Synology: „Systemsteuerung“ → „Hardware & Energie“ → „USV“ →
   Netzwerk-USV-Server aktivieren und die IP des Gateways erlauben.
2. In GateControl bei „USV-Status“ auf „Adresse einstellen“ klicken.
3. „Adresse des USV-Servers“ (private IPv4 – in einem Heimnetz ohne IPv4 eine
   private IPv6-Adresse wie `fd00::10`), „Port“ (meist 3493) und optional
   den USV-Namen eintragen (leer = die erste USV; Synology: `ups`).
4. „Speichern und einschalten“.

**Prüfen:** Die Karte zeigt „Netzbetrieb“ und den Akkustand.

## DNS-Filter

**Wofür:** Filtert Werbung, Tracker und Schadseiten für **alle** Geräte im
Heimnetz – auch Fernseher und Konsolen. Mit Profilen und Zeiten je Person
(z. B. Bildschirmzeit für Kinder: „Internet ganz aus“ oder nur bestimmte
Kategorien zu bestimmten Zeiten).

**Voraussetzungen:** Gateway 1.22.0+. Auf dem Gerät darf kein anderer
DNS-Dienst Port 53 belegen (z. B. das Paket „DNS Server“ der Synology,
Pi-hole oder systemd-resolved).

**Einschalten:**

1. Reiter „DNS-Filter“ → „DNS-Filter einschalten“.
2. Klicke „Anleitung“ und wähle deinen Router (FRITZ!Box, Speedport, Vodafone
   Station oder anderer Router).
3. Trage im Router die angezeigte Adresse des Gateways als **DNS-Server** ein
   („Im Router als DNS-Server eintragen:“). Bei der FRITZ!Box: „Heimnetz“ →
   „Netzwerk“ → „Netzwerkeinstellungen“ → „Weitere Einstellungen“ →
   „IPv4-Einstellungen“ → „Lokaler DNS-Server“. Nutzt dein Netz IPv6, trag
   auch die IPv6-Adresse ein.
4. Ein zweites DNS-Feld im Router leer lassen oder ein zweites Gateway
   eintragen. Eine andere Adresse (z. B. 8.8.8.8) lässt Geräte am Filter vorbei.
5. WLAN der Geräte einmal aus- und wieder einschalten.
6. Profile und Zeiten legst du unter „Profile“ an. Die Zeiten gelten in der
   Zeitzone des Servers.

**Zeiten:** Eine Zeit gilt an den gewählten Tagen von „Von“ bis „Bis“. Liegt
„Bis“ vor „Von“ (z. B. 21:00 – 07:00), geht sie über Mitternacht und endet am
nächsten Morgen – es zählt der Tag, an dem sie beginnt. Für einen ganzen Tag
(00:00 bis 24:00 Uhr) setzt du den Haken „Ganztägig“, z. B. „Sa–So ganztägig“.

**Mehrere Standorte:** Profile, Zeiten und Ausnahmen gehören zum Gateway, in
dessen Reiter du sie anlegst – nicht zu allen Gateways. Das Gateway zu Hause
und das in der Ferienwohnung oder im Büro haben also je eigene Profile.
Nur Gateways im selben Heimnetz (Reserve-Gateway, gleicher Router) teilen sich
die Einstellungen; der Reiter zeigt dann „Gilt im ganzen Heimnetz“.

**Wichtig:** Ist das Gateway aus, können die Geräte im Heimnetz keine Namen mehr
auflösen – das Internet wirkt dann „weg“. Ein zweites Gateway als Reserve hilft.

**Unterwegs (VPN-Geräte):** Der DNS-Filter des Gateways wirkt nur im Heimnetz.
Für Handys und Laptops, die per VPN verbunden sind, filtert der Server selbst –
mit dem Plugin „DNS-Schutz“; siehe [DNS-Schutz](#dns-schutz). Ein Profil kann
für beides gelten.

Willst du den Filter wieder abschalten, leere **zuerst** das Feld im Router.

Manche Router (viele Speedport-Modelle, Vodafone Station) erlauben keinen
eigenen DNS-Server. Dann trägst du ihn an den Geräten selbst ein; die Anleitung
in GateControl erklärt das.

**Prüfen:** In der „Prüfung“ der Anleitung steht „Router zeigt auf das Gateway“.

**Zweites Gateway zu Hause:** Der Filter gilt für alle Gateways im Heimnetz. Waren beide schon
verschieden eingerichtet, fragt der Reiter „DNS-Filter“: „Welcher Werbefilter gilt zu Hause?“ Bis
du wählst, behält jedes Gateway seinen Stand. Der ersetzte Stand bleibt eine Woche aufgehoben,
„Zurückholen“ bringt ihn zurück. Gehört ein Gerät an beiden verschiedenen Personen, steht es in
derselben Auswahl.

## VPN-Namen im Heimnetz

**Wofür:** Jedes VPN-Gerät hat einen Namen, zum Beispiel
`laptop-buero.vpn.example.com` (die Namen hier sind Beispiele; deine Zone
steht unter „Einstellungen“ → „VPN & Netzwerk“ → „Namen im VPN“). Unterwegs im
VPN lösen die Geräte diese Namen von selbst auf. Zu Hause kennt sie niemand:
Der Fernseher oder der PC im Heimnetz fragt den Router, und der weiß nichts von
ihnen. Mit dieser Funktion fragt das Gateway den Server durch den VPN-Tunnel –
Geräte zu Hause erreichen VPN-Geräte dann unter ihrem Namen.

**Voraussetzungen:**

- Der [DNS-Filter](#dns-filter) des Heimnetzes ist eingeschaltet und im Router
  als DNS-Server eingetragen. Nur dann fragen die Geräte im Heimnetz das
  Gateway nach Namen.
- Server **1.272.0** oder neuer und Gateway **1.39.0** oder neuer. Bei einem
  älteren Gateway steht der Hinweis am Schalter; er wirkt nach dem Update des
  Gateways ([Kapitel 6](06-gateway-aktualisieren.md)).
- Damit ein Gerät zu Hause ein VPN-Gerät auch **erreicht** (nicht nur seinen
  Namen auflöst), muss sein Weg ins VPN über das Gateway führen – wie bei jeder
  Adresse aus dem VPN.

**Einschalten:** Reiter „Funktionen“ → „Für das ganze Heimnetz“ → „VPN-Namen
im Heimnetz auflösen“ (Standard: aus). Der Schalter gilt für das ganze
Heimnetz: Hast du ein Reserve-Gateway im selben Heimnetz, gilt er dort von
selbst mit – auch nachdem die Reserve übernommen hat. Fehlt eine Voraussetzung,
steht ein Hinweis am Schalter; einschalten kannst du trotzdem.

**Wenn es nicht klappt:** Meldet ein Gateway, dass es den Namensdienst des
Servers nicht fragen kann oder keine Antwort bekommt, steht das mit dem Grund
am Schalter – bei mehreren Gateways im Heimnetz mit dem Namen des Gateways.
Solange lösen die Geräte zu Hause die VPN-Namen über dieses Gateway nicht auf.

| Schalter | Frage eines Geräts zu Hause nach `laptop-buero.vpn.example.com` |
|---|---|
| an | Das Gateway fragt den Server durch den Tunnel und gibt dessen Antwort weiter. |
| aus | Das Gateway antwortet selbst: „gibt es nicht“. |

**In keinem Fall** gibt das Gateway eine Frage nach diesen Namen an den Router
oder an einen DNS-Anbieter im Internet weiter. So verlassen die Namen deiner
Geräte das Haus nicht, und es kommt keine falsche Antwort der öffentlichen
Domain zurück. Das gilt für alle Zonen der „Namen im VPN“, auch für die alte
Schreibweise `gc.internal`.

Stellst du die Zone unter „Namen im VPN“ um, übernimmt das Gateway sie von
selbst – ohne Neustart. Ist der Tunnel unterbrochen, bekommen die Geräte für
diese Namen sofort eine Fehlermeldung statt zu warten; alle anderen Namen
funktionieren weiter.

**Was sich für `gc.internal` ändert:** Ein Gateway, das die Funktion kennt,
gibt Fragen nach `…gc.internal` nicht mehr an den Router weiter (der kannte die
Namen ohnehin nicht). Andere Namen mit der Endung `.internal`, etwa
`nas.internal`, gehen weiter an den Router.

## DNS-Schutz

**Wofür:** Filtert Werbung, Tracker und Schadseiten für alle Geräte, die über
das VPN von GateControl ins Internet gehen – Handys und Laptops unterwegs. Der
Server filtert selbst; es braucht kein zweites Gerät. Der DNS-Schutz ist eine
Funktion des Servers, kein Reiter am Gateway: Er kommt mit dem Plugin
„DNS-Schutz“ (Einstellungen › Plugins).

Der [DNS-Filter](#dns-filter) des Gateways und der DNS-Schutz ergänzen sich:

| Wo ist das Gerät? | Wer filtert? |
|---|---|
| Im Heimnetz (WLAN/LAN), ohne VPN | Der DNS-Filter des Gateways – wenn er eingeschaltet und im Router eingetragen ist |
| Per VPN mit GateControl verbunden | Der DNS-Schutz auf dem Server |
| VPN-Gerät mit eigenem DNS-Server, ausgenommenes Gerät, Gateway | Niemand – siehe „Grenzen“ |

Ein Profil kann für beides gelten („gilt zu Hause und unterwegs“, siehe unten).

**Voraussetzungen:**

- Server **1.267.0** oder neuer.
- Das interne DNS von GateControl ist eingeschaltet (das ist die Voreinstellung).
- Das Plugin „DNS-Schutz“ und eine Lizenz dafür. Ohne Lizenz oder wenn das
  Plugin ausgeschaltet wird, filtert der Server nicht; die Einstellungen
  bleiben erhalten.
- Für „Eltern unterbrechen für ihre Kinder“ und „Internet pausieren“: das
  Plugin „Familie“ (ab 1.15.0).
- Für „Mit Heimnetz-Profil verbinden“: ein Heimnetz-Gateway mit DNS-Filter.
- Für den Bildschirm in den Apps: Android-App ab 1.105, Windows-App GateControl
  Pro ab 1.84, GateControl Community ab 1.50.
  Ältere Apps zeigen ihn nicht; das Portal geht immer.

**Einrichten:**

1. Öffne „Einstellungen“ → „Plugins“ → „DNS-Schutz“ → „Einstellungen“. Beim
   ersten Aufruf startet der Dialog „DNS-Schutz einrichten“.
2. **Listen wählen.** Vorgeschlagen sind „Werbung & Tracker“ und „Schadsoftware
   & Betrug“. Die Auswahl gilt für alle VPN-Geräte und lässt sich später ändern.
3. **Einschalten.** Der Server lädt die Listen, prüft den Filter mit zwei Proben
   und schaltet dann das DNS der VPN-Geräte um. Dabei bleibt das DNS etwa eine
   Sekunde ohne Antwort.
4. **Fertig.** Lege danach bei Bedarf Profile an (Reiter „Profile“).

Mit „Später“ schließt du den Dialog; du findest ihn wieder über „Einrichten“ in
der Übersicht des Plugins.

**Listen & Ausnahmen:** Die Listen kommen aus dem Katalog von GateControl
(Werbung & Tracker, Schadsoftware & Betrug, Inhalte für Erwachsene,
Glücksspiel) – dieselben wie beim DNS-Filter des Gateways. Sie werden täglich
neu geladen; „Jetzt aktualisieren“ lädt sofort.

- **„Immer erlaubt“ / „Immer gesperrt“** gelten in jedem Profil. Ein Eintrag
  umfasst die Domain und alle Unterseiten. Steht eine Domain in beiden Feldern,
  gewinnt „Immer erlaubt“.
- **„Domain prüfen“** zeigt, ob und warum eine Adresse für ein Gerät gesperrt
  ist – mit Profil, Grund und dem treffenden Eintrag – und bietet „Für alle
  erlauben“ oder „Nur im Profil … erlauben“ an.
- Namen im eigenen Netz (Geräte, Routen, Portal) werden nie gesperrt.

**Profile:** Ein Profil bündelt Listen, Sichere Suche, Zeiten und eigene
Einträge. Mitglieder sind **Gruppen**, **Personen** und **Geräte**.

Welches Profil gilt? **Gerät schlägt Person schlägt Gruppe schlägt Standard:**
Hat ein Gerät ein eigenes Profil, gilt dieses. Sonst das Profil der Person, der
das Gerät gehört. Sonst das Profil der Gruppe. Sonst das Standardprofil. Stehen
zwei Profile auf derselben Stufe, gewinnt das weiter oben stehende.

- **Sichere Suche:** Google, Bing, DuckDuckGo und YouTube liefern nur
  jugendfreie Treffer.
- **Zeiten:** Tage und Uhrzeit, in der „Soziale Netzwerke“, „Spiele“, „Videos“
  oder alles gesperrt ist. Liegt „Bis“ vor „Von“, geht die Zeit über
  Mitternacht. Es gilt die Zeitzone des Servers.
- Das **Standardprofil** hat keine Mitglieder und lässt sich nicht löschen.
- Im Reiter „Geräte“ siehst du für jedes VPN-Gerät, welches Profil wirkt. Über
  „Profil ändern“ gibst du einem Gerät ein eigenes Profil oder nimmst es ganz
  aus.

**Zu Hause und unterwegs (Profil mit dem Heimnetz verbinden):** Hat dein
Heimnetz-Gateway einen DNS-Filter, kann ein Profil an beiden Orten gelten.
Öffne das Profil und wähle unter „Mit Heimnetz-Profil verbinden“

- **ein Profil des Heimnetzes:** Beim Speichern übernimmt das Profil dessen
  Listen, Sichere Suche, Zeiten, „Immer erlaubt“, „Immer gesperrt“ und
  Personen. Die bisherigen Angaben im DNS-Schutz werden ersetzt.
- **„Im Heimnetz … neu anlegen“:** Das Heimnetz bekommt dieses Profil mit
  seinem Inhalt und Namen.

Danach zeigt das Profil „gilt zu Hause und unterwegs“. Die Felder mit der
Marke „Heimnetz“ stehen im Heimnetz-Profil: Eine Änderung im DNS-Schutz wirkt
auch zu Hause, eine Änderung auf der Gateway-Seite wirkt in Sekunden auch
unterwegs. Nur im DNS-Schutz gelten der Name, Gruppen und Geräte. „Verbindung
lösen“ trennt die beiden wieder; beide behalten ihren Stand. Das Standardprofil
lässt sich nur mit dem Standardprofil des Heimnetzes verbinden, und ein
Heimnetz-Profil kann nur mit einem Profil verbunden sein.

**Unterbrechen:** Geht eine Seite nicht, lässt sich der Schutz für ein paar
Minuten ausschalten – in der Android-App (ab 1.105), in der Windows-App
(Pro ab 1.84, Community ab 1.50; Karte auf „Übersicht“ und Tray-Menü) und im Portal (Tab „DNS-Schutz“). Er schaltet sich von selbst wieder
ein. Solange wird für diese Geräte nichts gesperrt und nichts gezählt.

Wer darf für wen unterbrechen?

- **Jeder** für die eigenen Geräte.
- **Admins** für alle – auf der Einstellungsseite des Plugins für alle
  VPN-Geräte auf einmal (5 Min., 30 Min., 1 Std. oder „bis ich wieder
  einschalte“; „+30 Min.“ verlängert).
- **Eltern** (Plugin „Familie“) auch für die Mitglieder ihrer Familie, aber nie
  für Admins.

Im Reiter „Einstellungen“ des Plugins legst du fest, wer in der App
unterbrechen darf („Nur Admins“, „Alle Benutzer“ – die Voreinstellung – oder
„Je Profil“), die längste Dauer für Benutzer (5 Min., 30 Min., 1 Std. – die
Voreinstellung – oder 4 Std.) und ob Benutzer „Bis ich wieder einschalte“
wählen dürfen (Voreinstellung: nein). Wieder einschalten darf jeder für die
eigenen Geräte; eine Unterbrechung für alle Geräte beendet nur ein Admin. Jede
Unterbrechung steht mit Person und Dauer in der Aktivität von GateControl.

**„Internet pausieren“ aus Familie:** Pausiert jemand im Plugin „Familie“ das
Internet einer Person, gilt das auch für deren VPN-Geräte unterwegs
(Voreinstellung: an; abschaltbar unter „Einstellungen“ › „Heimnetz und
Familie“). Es antworten dann nur Einträge aus „Immer erlaubt“. Übersicht,
Geräteliste, Portal und die Windows-App (Pro ab 1.106, Community ab 1.50; Karte
und Tray-Menü) zeigen „Internet pausiert bis …“; „Unterbrechen“ wird
solange nicht angeboten, und beenden lässt sich die Pause nur in „Familie“.

**Fremden DNS und DoT sperren:** Der Schalter (Karte „Umgehung erschweren“) ist
nach der Installation **aus**. Eingeschaltet gilt für jedes Gerät, das gerade
gefiltert wird:

- Anfragen an fremde DNS-Server (Port 53) beantwortet der DNS-Schutz – mit dem
  Profil des Geräts.
- DNS über TLS (Port 853, „Privates DNS“ von Android) wird abgewiesen. Android
  im Modus „Automatisch“ nutzt dann das normale DNS.

Unberührt bleiben Geräte mit eigenem DNS-Server, ausgenommene Geräte und
Gateways mit den Netzen dahinter. Die Regeln entfallen, solange der Filter
ausgefallen ist, der Schutz aus ist oder für alle unterbrochen wurde; für ein
einzeln unterbrochenes Gerät entfallen sie, solange es unterbrochen ist.
**DNS über HTTPS (DoH) wird nicht gesperrt** – im Netz sieht es aus wie
normales HTTPS. Ein Gerät mit fest eingetragenem „Privatem DNS“ löst mit
eingeschalteter Sperre keine Namen mehr auf: Stelle es auf „Automatisch“ oder
nimm das Gerät aus.

**Abfrageprotokoll:** Nach der Installation ist es **aus** – der Server
speichert dann nur Zähler (Anfragen, gesperrt, häufigste gesperrte Domains),
nichts je Gerät. Eingeschaltet speichert er, welches Gerät wann welche Adresse
aufgerufen hat und ob sie gesperrt wurde.

- **Aufbewahrung:** 24 Stunden, 3, 7 (Standard) oder 30 Tage. Ältere Einträge
  löscht der Server von selbst.
- **Wer darf es sehen:** „Nur Admins“ oder „Benutzer sehen eigene Geräte“ (im
  Portal, nie die Geräte anderer).
- **Ausschalten** löscht das vorhandene Protokoll und die Zähler je Gerät.

**Wenn der Filter ausfällt:** Das Internet der Geräte läuft **ungefiltert
weiter**. Der Server prüft den Filter alle 2 Sekunden, schaltet in wenigen
Sekunden auf die normalen DNS-Server zurück und von selbst wieder auf den
Filter, sobald er antwortet. Solange steht im Dashboard und in der Übersicht
des Plugins ein roter Hinweis („Rückfall“); die Admins bekommen auf Wunsch eine
Mitteilung („Bei Ausfall des Filters“, auf Wunsch auch die Benutzer).
„Filter-Dienst neu starten“ hilft, wenn er hängt.

**Grenzen:** Gefiltert werden Geräte, die den DNS-Server von GateControl
benutzen. Nicht gefiltert werden:

- Geräte mit einem **eigenen DNS-Server** (in GateControl unter „Peers“ am
  Gerät eingetragen) – der Reiter „Geräte“ zeigt sie mit „Eigener DNS“.
- **Ausgenommene** Geräte und Gateways.
- **„Privates DNS“** in Android, ein Browser mit eigenem DNS (DoH), ein von
  Hand eingetragener DoH-Server, ein weiteres VPN oder ein Browser mit
  eingebautem Proxy. Gegen fremden DNS und DoT hilft „Fremden DNS und DoT
  sperren“, gegen DoH nicht.
- Apps, die in der GateControl-App **vom Tunnel ausgenommen** sind: Ihr
  Datenverkehr geht am VPN vorbei und damit auch am DNS-Schutz.

**Kinder: Gelten die Regeln von zu Hause auch im VPN?** Hat ein Kind (Rolle
„Kind“ in einer Familiengruppe) zu Hause im DNS-Filter Zeiten oder Sperren,
gelten sie im VPN nur, wenn der DNS-Schutz sie dort ebenfalls einhält. Fehlt
etwas, sagt GateControl es Administratoren an drei Stellen:

- **Dashboard**, „Braucht Aufmerksamkeit“: welches Kind, welche Geräte, warum und
  was hilft. „Ausblenden“ gilt für alle Administratoren, bis sich etwas ändert.
- **Sicherheits-Check**, „Regeln für Kinder im VPN“.
- **„Gerät hinzufügen“**, sobald du ein Kind als Besitzer wählst.

Am einfachsten verbindest du im DNS-Schutz das Profil des Kindes mit seinem
Profil zu Hause. GateControl sperrt und ändert dabei nichts von selbst. Eine
Unterbrechung meldet es erst nach einer Stunde. Ist das VPN am Gerät aus, gilt
unterwegs keine Regel, egal was hier eingestellt ist.

**Pi-hole-Anbindung entfernt (Version 1.268.0):** GateControl bindet Pi-hole
nicht mehr an – die Seite „Pi-hole“, die Pi-hole-Einstellungen, die Rechte
`pihole` und `pihole:control` für API-Tokens und die Adressen
`/api/v1/pihole/…` gibt es nicht mehr. Ersatz ist der DNS-Schutz. Beim Update
werden die gespeicherten Pi-hole-Einstellungen samt Zugangsdaten gelöscht, und
die VPN-Geräte nutzen wieder die normalen DNS-Server (oder den DNS-Schutz,
wenn er eingeschaltet ist) – ohne Namensauflösung steht kein Gerät da. War
Pi-hole eingerichtet, weist das Dashboard einmal darauf hin. Ein API-Token, das
nur Pi-hole-Rechte hatte, kann nichts mehr und wird gelöscht; das
Aktivitätsprotokoll nennt es („API token … deleted“). Dein Pi-hole selbst
bleibt unberührt und kann im Heimnetz weiterlaufen.

**Prüfen:** Die Übersicht des Plugins zeigt, ob gefiltert wird; „Domain
prüfen“ zeigt, ob und warum eine Adresse für ein Gerät gesperrt ist.

## Drucken & Scannen

**Wofür:** Von unterwegs zu Hause drucken (die Bordkarte liegt im Ausgabefach,
wenn du heimkommst) und vom Handy aus scannen – direkt ins Drive. Drucker und
Scanner bleiben im Heimnetz; GateControl stellt sie nicht ins Internet.

**Voraussetzungen:**

- Gateway 1.24.0+. Ist es älter, steht in der Zeile „Gateway zu alt – ab 1.24.0“.
- Drucker bzw. Scanner mit AirPrint/AirScan (IPP bzw. eSCL) im selben Heimnetz –
  das sind fast alle Geräte seit etwa 2015. Ältere erscheinen nicht.
- Das Plugin „Drucken & Scannen“ (Einstellungen › Plugins › Katalog). Am
  Gerät und an der Compose-Datei musst du nichts ändern – es läuft im
  Gateway selbst. Nur „Office-Dateien drucken“ braucht einen Zusatzdienst
  (siehe unten).

**Einschalten:** Reiter „Funktionen“ → Bereich „Geräte im Heimnetz“ →
„Drucken & Scannen“ einschalten. Nach etwa einer Minute steht dort, was das
Gateway gefunden hat („Gefunden: HP OfficeJet 8020 (Drucker + Scanner)“).
„Einstellungen im Plugin“ führt zu Geräten, Berechtigungen, Verlauf und der
Ablage der Scans.

**Prüfen:** Im Plugin unter „Geräte“ „Testseite“ drucken. Ist der Drucker aus,
wartet ein Auftrag bis zu 24 Stunden und startet, sobald er wieder da ist.
Meldet ein Gerät „Zertifikat geändert“, hat sich sein Sicherheitszertifikat
geändert (z. B. nach einem Firmware-Update) – im Plugin bestätigen, dann geht
es weiter.

### Drucken vom Android-Handy

Mit der Android-App ab 1.84.0 druckst du aus jeder App auf den Druckern zu
Hause – mit und ohne VPN. Der Auftrag läuft über den Server und das Gateway zu
Hause. Dafür braucht es das Plugin „Drucken & Scannen“ ab 1.0.1 und das Recht
„drucken“.

- **Druckdienst einschalten (einmal):** Android-Einstellungen › Verbundene
  Geräte › Drucken › „GateControl“. Im Druckdialog einer App heißen die
  Drucker dann „GateControl – …“ (mit dem Namen des Druckers).
- **Teilen:** ein PDF oder Bild teilen › „Mit GateControl drucken“ – Drucker,
  Kopien, Farbe, beidseitig, „Zu Hause drucken“.
- **Keine Drucker?** In der App unter Einstellungen › Drucken › „Drucken über
  GateControl“ steht, warum (Plugin nicht für die App verfügbar, kein Recht,
  keine Verbindung).

Ist der Drucker aus, wartet der Auftrag bis zu 24 Stunden („aus – druckt,
sobald er an ist“).

### Drucker ohne PDF (z. B. HP OfficeJet Pro 8720)

Viele Tintenstrahler nehmen über das Netz kein PDF an, nur ihre eigenen
Rasterformate (PWG-Raster, Apple-Raster/URF, PCLm, JPEG). Ein Gateway ab **1.30.0**
wandelt PDF-Dateien für solche Drucker beim Drucken selbst um – passend zu
Auflösung, Farbe, Papier und beidseitigem Druck des Druckers. Das gilt für
alles, was über GateControl druckt: Portal, Android-Druckdienst, Teilen,
Testseite.

- **Schalter:** In der Zeile „Drucken & Scannen“ „PDF für Drucker ohne PDF
  umwandeln“ (Standard an). Darunter steht, welche Drucker kein PDF nehmen und
  ob dieses Gateway für sie umwandelt.
- **„… nimmt kein PDF. PDF-Dateien … wandelt ein Gateway ab 1.30.0 um“:**
  Gateway aktualisieren ([Kapitel 6](06-gateway-aktualisieren.md)). Bis dahin
  drucken dort nur Bilder; eine PDF-Datei lehnt GateControl mit genau diesem
  Grund ab.
- **„Diesem Gateway fehlt das Werkzeug …“:** Das Gateway-Image ist älter als
  seine Version – über „Update auf …“ das aktuelle Image holen.
- **Raspberry Pi 3 oder Zero:** Das Umwandeln dauert dort länger, bei großen
  PDF-Dateien ein paar Minuten. Gedruckt wird trotzdem; wer das nicht möchte,
  schaltet es für dieses Gateway aus.
- Eine kaputte oder mit Kennwort geschützte PDF-Datei kann das Gateway nicht
  umwandeln – der Auftrag schlägt dann mit diesem Grund fehl.

### Office-Dateien drucken

Word, Excel, PowerPoint, OpenDocument und RTF druckt GateControl, wenn das
Gateway vorher ein PDF daraus macht. Das braucht LibreOffice – ein großer
Zusatzdienst, deshalb nur auf Wunsch je Gateway. Reine Text-Dateien (`.txt`)
gehen immer, auch ohne ihn.

- **Voraussetzung:** Gateway ab **1.33.0** (sonst „Texterkennung … kann ein
  Gateway ab 1.33.0“).
- **Einschalten:** In der Zeile „Drucken & Scannen“ „Office-Dateien drucken“
  anhaken. Darunter steht, was es kostet: einmal ≈ 200 MB herunterladen,
  ≈ 700 MB auf dem Datenträger, beim Umwandeln bis ≈ 500 MB Arbeitsspeicher.
- **„… brauchen einmalig die aktuelle Compose-Datei“:** auf „docker-compose.yml
  herunterladen“ klicken und die Datei wie beim Einrichten übernehmen (Synology:
  Projekt neu erstellen). Der Raspberry Pi richtet den Dienst selbst ein
  („wird eingerichtet“ – beim ersten Mal ein paar Minuten).
- **„Office-Dateien gehen jetzt“:** Im Portal, in der Android-App (Teilen ›
  „Mit GateControl drucken“) und überall sonst lassen sich diese Dateien jetzt
  drucken. Die Seitenzahl steht nach dem Umwandeln im Verlauf.
- **Wenig Arbeitsspeicher (unter 2 GB) oder Raspberry Pi 3/Zero:** es geht,
  das Umwandeln dauert aber länger. Ein Hinweis, kein Verbot.
- Der Dienst hat kein Netz und keine Rechte; Makros in Dokumenten laufen nicht.

### Texterkennung für Scans

Mit „Texterkennung für Scans (durchsuchbare PDFs)“ kann man beim Scannen im
Plugin „Durchsuchbares PDF“ wählen: Das PDF im Drive hat dann unsichtbaren
Text über dem Bild – Suchen, Markieren, Kopieren gehen, und die Suche im Drive
findet das Dokument über seinen Inhalt. Erkannt werden Deutsch und Englisch.

- **Voraussetzung:** Gateway ab **1.33.0**; die Texterkennung ist im Image
  (≈ 45 MB), kein Zusatzdienst.
- **Einschalten:** In der Zeile „Drucken & Scannen“ „Texterkennung für Scans“
  anhaken. Es reicht ein Gateway damit – auch für Scanner an anderen Gateways.
- **Dauer:** auf einem PC 1–3 Sekunden je Seite, auf einem Raspberry Pi 3 oder
  Zero etwa eine Minute. Es läuft immer nur eine Texterkennung zugleich; der
  Scan selbst ist sofort da. Klappt sie nicht (zu lange, Gateway aus), legt das
  Plugin das normale PDF ab und sagt das.
- **„Diesem Gateway fehlt die Texterkennung“:** über „Update auf …“ das aktuelle
  Image holen.

### Papier, Fach und Druckstatus

Nennt ein Drucker seine Papierformate und Fächer (Gateway ab 1.33.0), kann man
im Plugin und in der Android-App A4, A5, Letter oder Fotopapier (10 × 15 cm)
wählen und – im Plugin – das Fach (z. B. „Fotofach“). Was der Drucker nicht
nennt, wird nicht angeboten; dann druckt er auf seinem Standardpapier.
Hält der Drucker beim Drucken an, steht der Grund im Verlauf und in der
Android-App („Papier fehlt“, „Klappe offen“, „Papierstau“ …); geht es weiter,
verschwindet er wieder. Drucker, die außer JPEG nur PCLm nennen (manche
HP-Modelle), bekommen PDF-Dateien jetzt als PCLm.

### Drucker wird nicht gefunden

Unter dem Schalter steht, was die letzte Suche gesehen hat („Letzte Suche
heute 12:03: mDNS-Antworten 14, Druck-/Scandienste 3, Geräte 1“); „Neu
suchen“ sucht sofort.

- **„Dieses Gateway meldet noch nicht …“:** Das Gateway ist älter als die
  verbesserte Suche – zuerst aktualisieren ([Kapitel 6](06-gateway-aktualisieren.md)).
  Ältere Versionen übersehen neben avahi/Bonjour des Hosts (Synology, QNAP)
  viele Drucker.
- **„mDNS-Antworten 0“:** Die Suche kommt nicht beim Gateway an – etwa wenn der
  Container nicht im Host-Netz läuft, das WLAN Multicast filtert oder der
  Drucker im Gäste-WLAN bzw. einem anderen VLAN steht.
- **„verworfen: anderes Subnetz“:** Der Drucker hat eine Adresse außerhalb des
  Heimnetzes des Gateways. Von sich aus spricht das Gateway nur mit Geräten im
  eigenen LAN – trag die Adresse ein (nächster Punkt).
- **Per IP-Adresse hinzufügen:** „Drucker nicht gefunden? Per IP-Adresse
  hinzufügen“ → Adresse eintragen (steht im Netzwerk-Menü am Drucker oder in
  der Geräteliste des Routers) → „Hinzufügen“ → „Speichern“. Das Gateway fragt
  das Gerät dann direkt (IPP auf Port 631 bzw. 443, eSCL auf 80 bzw. 443).
  Nur private Adressen (10.x, 172.16–31.x, 192.168.x), höchstens 16; die
  Adresse im Router am besten fest vergeben. Im Fenster steht je Adresse, ob
  das Gateway sie erreicht hat.

## Kameras

**Wofür:** Kameras im Heimnetz (z. B. Reolink, Tapo, Hikvision – alles mit ONVIF
oder RTSP) im Plugin „Tür & Kamera“: Standbilder, Live-Bild über GateControl,
Clips bei Bewegung. Ohne Hersteller-Cloud – Bilder und Clips bleiben auf dem
Gateway (bei der Synology auf der NAS).

**Voraussetzungen:**

- GateControl-Server 1.240.0+ ([Updates](02-server-einrichten.md#29-updates-einrichten)).
- Gateway 1.28.0+. Ist es älter, steht in der Zeile „Gateway zu alt – ab 1.28.0“.
- An der Kamera **ONVIF** bzw. **RTSP** einschalten:
  - Reolink: App oder Weboberfläche › Einstellungen › Netzwerk › Erweitert ›
    Server-Einstellungen › ONVIF und RTSP an (Port ONVIF meist 8000).
  - Tapo: App › Kamera › Einstellungen › Erweitert › **Kamerakonto** anlegen –
    Benutzer und Passwort dieses Kontos trägst du in GateControl ein (nicht dein
    TP-Link-Konto). ONVIF-Port 2020.
  - Andere: im Handbuch der Kamera nach „ONVIF“ oder „RTSP“ suchen.
- Das Plugin „Tür & Kamera“ (Einstellungen › Plugins › Katalog) ab 1.6.0.
- Synology/Linux: einmal die aktuelle Compose-Datei mit dem Dienst `kameras`
  (nur ffmpeg, ≈ 80 MB). Fehlt er, bietet die Zeile „docker-compose.yml
  herunterladen“ an – herunterladen, Projekt neu erstellen
  ([Kapitel 6](06-gateway-aktualisieren.md#63-synology-compose-datei-erneuern)). Ohne ihn gehen Suche,
  Testbild und Bewegungsmeldungen schon, Live-Bild und Clips noch nicht. Einen
  Ordner der NAS für die Clips wählst du in der Zeile unter „Speicherort und Netze“
  (siehe „Aufnahmen“). Das Raspberry-Pi-Image legt den Dienst selbst
  an; ältere Images (vor Gateway 1.28.0) brauchen dafür ein neues Image.

**Einschalten:** Reiter „Funktionen“ → „Geräte im Heimnetz“ → „Kameras“. Dann
im Plugin „Tür & Kamera“ › „Kamera hinzufügen“: das Gateway sucht Kameras
(„Reolink E1 Zoom · 192.168.1.73 · ONVIF – neu gefunden“) oder du gibst eine
Adresse `rtsp://…` selbst ein, dazu Name, Benutzer und Passwort der Kamera.
„Verbinden und testen“ zeigt ein Testbild; erst dann ist die Kamera gespeichert.
Das Passwort liegt verschlüsselt auf dem Server und geht nur an das Gateway.

**Kameras mit HTTPS** (Gateway 1.29.0+, GateControl 1.242.0+, Plugin 1.7.0+):
Bietet eine Kamera ONVIF nur über HTTPS an, findet das Gateway das selbst (zuletzt
Port 443) – oder du setzt beim Hinzufügen „HTTPS“. Das Zertifikat wird **immer
geprüft**. Die meisten Kameras haben ein selbst signiertes Zertifikat; dann
meldet der Test „Das Zertifikat der Kamera ist nicht vertrauenswürdig“. Nur wenn
du der Kamera in deinem Heimnetz vertraust, setze dort „Zertifikat nicht prüfen“
(je Kamera, später unter „Aufnahmen“ wieder abschaltbar). Die Verbindung bleibt
verschlüsselt und geht weiter nur an die Adresse der Kamera.

**Aufnahmen:** je Kamera „bei Bewegung (Personen, Autos, Tiere)“, „bei Bewegung,
nur wenn niemand zu Hause ist“ (aus der Anwesenheit der Familie – ist sie
unbekannt, nimmt das Gateway nicht auf) oder „nie – nur Live-Bild“. Ein Clip
beginnt 5 Sekunden vor der Bewegung und endet 10 Sekunden danach (höchstens
2 Minuten). Bewegung, Personen und Fahrzeuge erkennt die **Kamera selbst**
(ONVIF-Ereignisse) – das Gateway rechnet nichts nach. Aufbewahren 7, 14 oder
30 Tage; unter 1 GB freiem Platz nimmt das Gateway nichts Neues auf. Die Clips
liegen im Docker-Volume `cam-recordings`. **Speicherort ändern** (GateControl
1.242.0+): Zeile „Kameras“ › „Speicherort und Netze“ › „Speicherort für Clips“,
z. B. `/volume1/kameras` (den Ordner vorher in der File Station anlegen). Danach
„docker-compose.yml herunterladen“ und das Projekt neu erstellen – kein SSH, keine
`.env`. Die Zeile zeigt „Clips im Ordner /volume1/kameras“; solange das Gateway
noch den alten Speicher nutzt (Gateway 1.29.0+ meldet das), steht dort „gilt erst
mit der neuen Compose-Datei“. Auf dem Raspberry Pi bleiben die Clips auf der
SD-Karte. Eine schon gesetzte `GC_CAMERA_DIR` in der `.env` geht weiter vor.

**Live-Bild:** nur, wenn das Handy oder der PC im **VPN** ist (oder im selben
Netz wie der Server). Unterwegs ohne VPN zeigen Portal und App alle 10 Sekunden ein
neues Standbild. Im Portal spielen Safari und Edge/Chrome auf dem Handy das Bild
selbst; **Firefox** und Chrome/Edge am PC spielen es ab GateControl 1.242.0 über
den eingebauten Player (Media Source Extensions, ohne externe Bibliothek).
Kameras mit H.265 laufen in vielen Browsern nicht – dann den Unterstrom (meist
H.264) wählen. Push mit Standbild bei Personen kommt höchstens einmal pro
Kamera alle 5 Minuten, mit dem Knopf „Ansehen“; jede Person kann ihn je Kamera
für sich abschalten (Portal-Tab „Tür“ und Apps, Plugin 1.7.0+).

**Hinweise statt Verbote:** Auf einem Raspberry Pi 3 B+ steht „Kameras: höchstens
1 Kamera mit Bewegungserkennung“, auf einem Pi 4 „höchstens 4“. Einschalten
bleibt möglich. Kameras außerhalb des eigenen Heimnetzes (z. B. ein eigenes
Kamera-VLAN) erreicht das Gateway nur, wenn das Netz unter „Speicherort und
Netze“ › „Weitere Netze für die Kamera-Suche“ steht (private Netze, /16 bis /30,
höchstens 8; per API `PUT /api/v1/gateways/:id/features { cameras: { subnets } }`).

**Datenschutz:** Ton nimmt das Gateway nur auf, wenn du ihn je Kamera
einschaltest – Gespräche aufzuzeichnen ist nur mit Einverständnis aller erlaubt.
Wer welche Kamera sehen darf, legst du im Plugin unter „Berechtigungen“ fest
(Spalte „sieht“): nur diese Personen sehen sie im Portal und in der App, bekommen
den Push und finden die Clips.

## Videos umwandeln

**Wofür:** Manche Videos laufen nicht auf jedem Gerät – vor allem H.264 mit
10 Bit („High 10“): Handy, Fire TV und Windows können das nicht selbst abspielen,
und eine NAS wie die DS918+ schafft das Umwandeln beim Abspielen nicht flüssig.
Mit „Videos umwandeln“ wandelt die NAS solche Dateien **nachts** mit ihrer
Intel-Grafik in H.264 mit 8 Bit um. Ton, Untertitel, Kapitel und Schriften bleiben
unverändert, die Datei bleibt MKV. Welche Videos und wann, entscheidet das Plugin
„Medien“ (Seite „Umwandeln“).

**So funktioniert es:** Die neue Datei ersetzt das Original unter **demselben
Namen** – Jellyfin behält „gesehen“ und den Fortschritt. Das Original liegt bis
zum Ablauf der Frist (Standard 14 Tage, im Plugin einstellbar) im Ordner
`.gc-papierkorb` derselben Freigabe und lässt sich im Plugin mit einem Klick
zurückholen. Bevor getauscht wird, prüft der Dienst die neue Datei (Spuren,
Kapitel, Dauer, 8 Bit) und spielt sie einmal ganz durch; geht etwas schief, bleibt
das Original, wo es ist. Schaut gerade jemand über Jellyfin, hält das Plugin die
Umwandlung an.

**Voraussetzungen:**

- Gateway 1.50.0+ auf einem Gerät mit Intel- oder AMD-Prozessor (64 Bit) und Docker,
  z. B. Synology DS918+. Ist das Gateway älter, steht in der Zeile „Gateway zu alt –
  ab 1.50.0“. Auf dem Raspberry Pi gibt es den Dienst nicht.
- Für schnelles Umwandeln eine Intel-Grafik (`/dev/dri/renderD128`). Ohne sie geht
  es nur, wenn du „Ohne Grafik erlauben (langsam)“ einschaltest – eine Folge dauert
  dann Stunden statt Minuten.
- Das Plugin „Medien“ (Einstellungen › Plugins › Katalog) in der Fassung mit der Seite
  „Umwandeln“. Bei der Installation fragt GateControl nach dem Recht **„Videos
  umwandeln“** – es darf Dateien in den gewählten Medienordnern ersetzen und ist
  deshalb als heikles Recht markiert.

**Einrichten (Synology):**

1. **Eigenen Benutzer anlegen:** DSM › Systemsteuerung › Benutzer & Gruppe ›
   „Erstellen“, z. B. `gc-umwandeln`, ohne Zugriff auf Anwendungen. Bei
   „Berechtigungen für gemeinsame Ordner“ **Lesen/Schreiben nur** für die
   Medien-Freigabe(n), alle anderen „Kein Zugriff“.
2. **Zahlen nachsehen** (SSH oder Aufgabenplaner): `id gc-umwandeln` zeigt z. B.
   `uid=1034 … gid=100`.
3. **Einschalten:** Gateway › Reiter „Funktionen“ › „Geräte im Heimnetz“ ›
   „Videos umwandeln“. Unter **„Ordner und Benutzer“** die Medienordner eintragen –
   genau den Pfad, den auch Jellyfin kennt, z. B. `/volume2/mediathek` (höchstens 8,
   keiner in einem anderen) – und UID und GID aus Schritt 2.
4. **docker-compose.yml herunterladen** (Knopf in der Zeile) und das Projekt im
   Container Manager neu erstellen ([Kapitel 6](06-gateway-aktualisieren.md#63-synology-compose-datei-erneuern)).
   Die Datei enthält den Dienst `umwandeln` mit deinen Ordnern (innen derselbe Pfad
   wie außen), dem Benutzer und der Gruppe des Grafik-Geräts, die das Gateway
   gemeldet hat (auf DSM 7 meist die Gruppe `videodriver`). Die Rechte von
   `/dev/dri/renderD128` nicht ändern – kein `chmod 666`.

**Was die Zeile zeigt:** die Medienordner und den Benutzer, was das Gateway gefunden
hat („Gefunden: Intel iHD … · Grafik-Gerät (Gruppe 937) · Verfahren VAAPI (ICQ, QVBR) ·
frei 1,8 TB“), ob gerade umgewandelt wird, wie viele Aufträge warten und wie viel im
Papierkorb liegt. Hinweise statt Verbote:

- **„Dem Dienst fehlt die Gruppe des Grafik-Geräts“:** Das Gateway meldet die richtige
  Gruppe – die neue docker-compose.yml trägt sie ein.
- **„Ein Medienordner ist im Dienst noch nicht eingehängt“:** Du hast einen Ordner
  hinzugefügt; er gilt erst mit der neuen docker-compose.yml.
- **„Ein Medienordner ist schreibgeschützt“:** Dem Benutzer aus Schritt 1 fehlt das
  Schreibrecht auf die Freigabe.
- **„Keine nutzbare Grafik gefunden“:** Ohne `/dev/dri/renderD128` lässt die
  docker-compose.yml die Zeilen `devices:` weg; umgewandelt wird nur mit „Ohne Grafik
  erlauben“.

**Platz:** Vor jedem Auftrag prüft der Dienst den freien Platz (Größe des Originals
× 1,2 + 2 GB, danach bleiben mindestens 20 GB und 5 % frei). Reicht er nicht, zeigt
das Plugin „zu wenig Platz“ und versucht es in einer späteren Nacht. Bei
Btrfs-Schnappschüssen wird der Platz eines Originals erst frei, wenn auch die
Schnappschüsse ablaufen.

**Gateway-Update:** Ein Update des Gateways in der Nacht startet die laufende
Umwandlung neu – die Datei beginnt von vorn, ein schon geschehener Tausch gilt als
fertig.

**Sicherheit:** Der Dienst hat kein Netz, keine Rechte, läuft nie als root und kann
nur in die eingehängten Medienordner schreiben. Er sieht keinen API-Schlüssel; mit
Jellyfin spricht nur das Plugin auf dem Server. Pfade prüfen Server, Gateway und
Dienst je einmal (kein symbolischer Link, nur unter den gewählten Ordnern).

## Funk (Zigbee, Bluetooth, Thread)

**Wofür:** Zigbee-Lampen, -Steckdosen und -Sensoren (IKEA, Philips Hue, Aqara …)
über einen Funkstick am Gateway, Bluetooth-Thermometer (BTHome, Shelly BLU, Xiaomi –
auch verschlüsselte) und ein Thread-Netz für Matter-Geräte. Alles schaltest du im
Reiter „Funk“ – ohne SSH und ohne `settings.txt`.

**Voraussetzungen:**

- Gateway 1.25.0+. Ist es älter, steht in der Zeile „Gateway zu alt – ab 1.25.0“.
  zigbee2mqtt, Thread und Schlüssel für verschlüsselte Sensoren brauchen ein Gateway
  **nach 1.31.0** – sonst steht im Reiter „Gateway-Update nötig“.
- Zigbee mit **deCONZ**: ein Funkmodul von dresden elektronik – ConBee II/III am USB
  oder RaspBee II auf der Pi-Leiste.
- Zigbee mit **zigbee2mqtt**: für Sticks, die deCONZ nicht spricht – Sonoff
  ZBDongle-E/-P, Home Assistant SkyConnect/ZBT-1/ZBT-2, CC2652- und EFR32-Sticks
  (ConBee geht auch). zigbee2mqtt spricht über den MQTT-Broker des Gateways; der
  Reiter bietet „Edge und MQTT einschalten“ an, wenn er noch aus ist.
- **Thread:** ein Stick mit **RCP-Firmware** (OpenThread): SkyConnect/ZBT-1, ZBT-2,
  ZBDongle-E oder ein nRF52840-Dongle.
- **Ein Stick bedient nur einen Funk.** Auf „Automatisch“ bekommt Zigbee zuerst
  einen Stick, Thread einen anderen. Steckt nur ein Multi-Stick, steht bei Thread
  „Stick belegt“. Die Liste „Funksticks“ im Reiter zeigt, welcher Stick was bedient
  und wozu er passt – und dort legst du ihn auf Wunsch von Hand fest (siehe unten).
- **Firmware:** Multi-Sticks (SkyConnect, ZBDongle-E) können Zigbee *oder* Thread –
  je nach Firmware. Das Gateway sieht die Firmware nicht; gewechselt wird im Browser
  mit dem Web-Flasher des Herstellers.
- **Synology/Linux:** die Dienste (deCONZ, zigbee2mqtt, Border Router) bringt die
  Compose-Datei mit. Fehlt einer, zeigt der Reiter „docker-compose.yml herunterladen“ –
  einmal herunterladen, Projekt neu erstellen ([Kapitel 6](06-gateway-aktualisieren.md)).
- **Raspberry-Pi-Image:** nichts zu tun; das Gateway startet die Dienste selbst.
  Auf einem Pi 3 oder Zero (bis 1 GB) laufen zigbee2mqtt (≈ 120 MB) und der Border
  Router (≈ 60 MB) auch – der Reiter weist nur darauf hin, dass es eng werden kann.
- Bluetooth: eingebaut (Pi ab diesem Image) oder ein USB-Bluetooth-Stick. Eine NAS hat
  meist kein Bluetooth.

**Einschalten:** Reiter „Funktionen“ → „Geräte im Heimnetz“ → „Funk (Zigbee,
Bluetooth, Thread)“ einschalten, oder im Reiter „Funk“ Zigbee, Bluetooth und Thread
einzeln. Bei Zigbee wählst du den **Zigbee-Dienst**: „deCONZ“ oder „zigbee2mqtt“.
deCONZ steht anfangs auf „automatisch“: läuft, sobald ein ConBee oder RaspBee erkannt
ist. Steckt ein Stick, der nur zu zigbee2mqtt passt, sagt der Reiter das.

**Sticks von Hand festlegen:** Im Reiter „Funk“ unter „Funksticks“ steht neben jedem
Stick „Wofür?“ mit „Automatisch (Standard)“, „Zigbee“, „Thread“ und „nicht verwenden“.
Die Wahl geht vor; „Automatisch“ verteilt nur die übrigen Sticks. Das Gateway erkennt
den Stick an seiner Seriennummer (Kennung wie in `/dev/serial/by-id`) – auch nach
dem Umstecken in eine andere Buchse. Hat ein Stick keine eigene Seriennummer, gilt
die Wahl für die USB-Buchse (der Reiter sagt das). Ohne SSH: Das Gateway gibt dem
Dienst (deCONZ, zigbee2mqtt, Border Router) selbst den gewählten Stick.

- **Steckt ein gewählter Stick nicht**, bleibt er mit „nicht eingesteckt“ in der Liste,
  und der Funk wartet auf ihn („Stick fehlt“) – er nimmt keinen anderen Stick, damit
  zigbee2mqtt nicht auf einem fremden Stick ein neues Netz aufmacht. Wieder einstecken
  oder auf „Automatisch“ stellen.
- **Hinweise, keine Sperren:** Zwei Sticks für denselben Funk – der zuerst gewählte
  zählt, der andere bleibt frei. Ein Funk ist aus – der Stick wird genommen, sobald er
  an ist. Passt der Stick laut Erkennung nicht (deCONZ an einem Nicht-ConBee, Thread an
  einem Stick ohne bekannte RCP-Firmware), nimmt das Gateway ihn trotzdem – praktisch
  nach dem Umflashen. Nur zigbee2mqtt kann einen Stick ohne passenden Adapter gar nicht
  ansteuern („Stick passt nicht“).
- „nicht verwenden“: Kein Dienst fasst den Stick an – z. B. für einen Stick, den ein
  anderes Programm am selben Rechner nutzt.
- Braucht ein Gateway **nach 1.33.1** (also ab 1.34.0). Bei älteren Gateways ist die
  Auswahl gesperrt, mit einem Hinweis auf die Version; sie teilen weiter automatisch zu.

**Geräte anlernen:** Im Reiter „Funk“ bei Zigbee „Anlernen starten“ – GateControl
sucht 3 Minuten. Gerät in den Kopplungsmodus bringen (meist Knopf 5 s drücken). Das
neue Gerät erscheint mit „neu“; „In Smart Home benennen“ öffnet es im Plugin Smart
Home. Mit deCONZ: Ist Smart Home noch nicht verbunden, steht dort „Im Smart Home
einbinden“ – GateControl legt die Route an, gibt deCONZ kurz frei und das Plugin
verbindet das Gateway sofort selbst ([Kapitel 4](04-edge-und-smart-home.md#zigbee-mit-deconz-raspberry-pi)). Mit zigbee2mqtt
erscheinen die Geräte von selbst in Smart Home (Quelle „Funk“ des Gateways); der
Reiter listet sie mit ihren Werten, „Entfernen“ meldet ein Gerät aus dem Zigbee-Netz ab.

**Bluetooth-Sensoren:** Das Gateway hört nur zu, es verbindet sich mit nichts.
Neue Sensoren stehen als „unbekannt“ da – „Übernehmen“ und einen Namen geben (z. B.
„Keller“); nur übernommene Sensoren erscheinen in Smart Home, die der Nachbarn
bleiben draußen. **Verschlüsselte Sensoren** (BTHome mit Schlüssel, z. B. Shelly BLU
mit Verschlüsselung; Xiaomi-Originalfirmware mit Bindkey) zeigen „Schlüssel fehlt“.
Den Schlüssel (32 Zeichen) gibst du beim Übernehmen oder mit „Schlüssel eintragen“
ein. GateControl speichert ihn verschlüsselt und gibt ihn nur an dieses Gateway –
nie in die Konfiguration oder ins Protokoll. Danach steht dort „entschlüsselt“ mit
den Werten, bei einem falschen Schlüssel „Schlüssel falsch“. Ältere Xiaomi-Sensoren
mit der alten Verschlüsselung (vor MiBeacon v4) gehen nicht.

**Thread / Matter:** Thread einschalten – das Gateway startet den OpenThread Border
Router. Hat er noch kein Netz, wählst du „Netz anlegen“ oder „Vorhandenem Netz
beitreten“ (Datensatz eines anderen Border Routers einfügen, z. B. aus Home
Assistant › Einstellungen › Thread). Läuft das Netz, zeigt der Reiter Name, Kanal und
PAN; „Datensatz anzeigen“ gibt den Zugang für einen Matter-Controller heraus (nur an
eigene Geräte weitergeben). **Für Matter über Thread fehlt dann noch ein
Matter-Controller** (Apple Home, Google Home, Home Assistant mit Matter-Server), der die
Geräte aufnimmt – GateControl nimmt Matter-Geräte selbst noch nicht auf. Leitet der
Gateway-Host IPv6 nicht weiter, sagt der Reiter das: Ohne `net.ipv6.conf.all.forwarding=1`
am Host finden Controller im Heimnetz die Thread-Geräte nicht. Matter-Geräte im WLAN
gehen schon jetzt über Smart Home.

**Wenn etwas hakt:** „Freigabe nötig“ heißt: deCONZ hat ein Phoscon-Passwort und lässt
GateControl nicht hinein – einmal in Phoscon (Port 8090 des Gateways, mit „Für Amazon Alexa
freigeben“ Port 80) Gateway ›
Erweitert › „App authentifizieren“, dann „Erneut versuchen“. „MQTT aus“ bei
zigbee2mqtt: „Edge und MQTT einschalten“. Beendet sich zigbee2mqtt oder der Border
Router immer wieder, passt meist die Firmware des Sticks nicht (Zigbee-Firmware für
zigbee2mqtt, RCP-Firmware für Thread). „Stick fehlt“: der von Hand gewählte Stick
steckt nicht – unter „Funksticks“ wieder einstecken oder auf „Automatisch“ stellen.

### Für Amazon Alexa freigeben

**Wofür:** Amazon Echo/Alexa soll die Zigbee-Lampen, -Steckdosen und -Sensoren des
Gateways finden („Alexa, schalte das Flurlicht ein“). Alexa findet sie nur über die
Hue-Bridge-Emulation von Phoscon – und die geht nur, wenn Phoscon auf **Port 80**
läuft. Auf dem Raspberry Pi hat Port 80 sonst die Seite des Gateways im Heimnetz.

**Voraussetzungen:**

- **Raspberry-Pi-Image** mit RaspBee oder ConBee und dem Zigbee-Dienst **deCONZ**.
  Mit zigbee2mqtt ist der Schalter ausgegraut („Geht nur mit deCONZ/Phoscon“). Docker
  auf einer NAS oder einem Linux-Rechner und Proxmox (LXC) zeigen ihn nicht.
- Ein Gateway, das den Schalter kennt; der deCONZ-Dienst braucht die Compose-Datei ab
  dem Host-Update 1.64.0. Ist sie älter, steht dort „Für Alexa braucht der deCONZ-Dienst
  auf dem Pi die neue Compose-Datei“ – sie kommt mit dem nächsten Gateway-Update.
- Ein **Phoscon-Passwort** (Phoscon fragt beim ersten Öffnen danach).
- Echo und Gateway im selben Heimnetz (Alexa sucht per UPnP, das geht nicht über
  Router-Grenzen hinweg).

**Einschalten:** Reiter „Funk“ → Karte Zigbee → **„Für Amazon Alexa freigeben“**
(Standard: aus). Das Gateway gibt Port 80 frei und startet deCONZ auf Port 80 neu
(dauert einige Sekunden). Danach gilt:

- **Phoscon:** `http://<Adresse des Gateways>` (ohne Port). Der WebSocket bleibt auf 8091.
- **Seite des Gateways im Heimnetz:** nur noch `http://<Adresse des Gateways>:8642` –
  dort steht auch der Hinweis „Für Amazon Alexa freigegeben“.
- **Routen:** Routen auf Phoscon dieses Gateways (z. B. die von „Im Smart Home
  einbinden“) stellt GateControl selbst von 8090 auf 80 um, beim Ausschalten zurück.
  Das Plugin Smart Home folgt der Route, dort ist nichts zu tun.

**In der Alexa-App:**

1. Hattest du vorher ein anderes Gateway (z. B. eine alte Phoscon-Box) in Alexa: dessen
   Geräte in der Alexa-App löschen, sonst stehen sie doppelt da.
2. In GateControl **„Alexa koppeln (60 s)“** drücken (erscheint, sobald Phoscon auf
   Port 80 läuft). Das gibt deCONZ 60 Sekunden für neue Apps frei – Alexa legt sich dabei
   einen eigenen Zugang an. Alternativ in Phoscon › Einstellungen › Gateway › Erweitert ›
   „App authentifizieren“.
3. Innerhalb dieser 60 Sekunden in der Alexa-App **„Geräte suchen“** (oder „Alexa, suche
   neue Geräte“).

**Ausschalten:** Schalter aus – Phoscon läuft wieder auf Port 8090, die Seite des
Gateways bekommt Port 80 zurück. Die Geräte in Alexa reagieren dann nicht mehr.

**Wenn Alexa nichts findet:** Läuft Phoscon unter `http://<Adresse des Gateways>`?
Phoscon-Passwort gesetzt? „Alexa koppeln“ gedrückt und innerhalb von 60 Sekunden gesucht?
Echo im selben Netz (kein Gäste-WLAN, keine Client-Isolation)? Dann noch einmal suchen.

### Firmware des Funkmoduls aktualisieren

**Wofür:** Die Firmware von **RaspBee II, ConBee II und ConBee III** (mit deCONZ)
aktualisierst du direkt in GateControl – ohne Phoscon, ohne SSH und ohne den Stick
abzuziehen.

**Voraussetzungen:** Gateway **1.62.0** oder neuer (ältere zeigen bei Zigbee „ab
Gateway 1.62.0“). Auf Synology/Linux braucht der Dienst `deconz` den Wächter der
aktuellen Compose-Datei – ist er älter, steht in der Zigbee-Karte
„docker-compose.yml herunterladen“; einmal herunterladen und das Projekt neu erstellen. Auf dem Raspberry
Pi gehören Wächter und Reset des RaspBee zu den **Host-Teilen** auf dem Pi: Mit dem
Host-Updater kommen sie mit dem nächsten Gateway-Update („Kommt mit dem Update“);
ein Pi mit älterem Image braucht ihn einmal – die Zigbee-Karte sagt dann
„Neues Pi-Image nötig“ und zeigt den Nachrüst-Befehl ([6.5](06-gateway-aktualisieren.md#65-raspberry-pi-neues-image-flashen)).

**So geht es:**

1. Einmal am Tag vergleicht das Gateway die laufende Firmware mit der neuesten
   geprüften. Gibt es eine neuere, steht in der Zigbee-Karte **„Firmware-Update
   verfügbar“** mit „Installiert … · verfügbar …“ und wann zuletzt geprüft wurde; in
   der Gateway-Liste trägt das Gateway das Abzeichen **„Zigbee-Update“**. Geschrieben
   wird nie von selbst.
2. **„Firmware aktualisieren …“** zeigt Modul, installierte und neue Version. Das
   dauert **etwa 2 Minuten**; in der Zeit ist Zigbee aus (Lampen schalten nicht,
   Sensoren melden nichts, Ketten mit Zigbee-Geräten warten). Häkchen setzen, dann
   „Jetzt aktualisieren“.
3. Vorher legt GateControl immer eine **Sicherung des Zigbee-Netzes** an (wie „Backup“
   in Phoscon, mit dem Netzschlüssel). Die letzten drei bleiben auf dem Gateway;
   „Sicherung herunterladen“ geht nur für Admins.
4. Das Fenster zeigt die Schritte (sichern, Firmware laden und prüfen, deCONZ anhalten,
   schreiben, deCONZ starten, prüfen). **Du kannst es schließen** – das Update läuft
   auf dem Gateway weiter, der Stand steht in der Zigbee-Karte. Gateway jetzt nicht
   ausschalten und den Stick nicht abziehen.
5. Danach steht da, ob Kanal und Netz gleich geblieben sind und wie viele Geräte zurück
   sind. Batteriegeräte melden sich oft erst nach ein paar Minuten.

**Woher die Firmware kommt:** Jedes Gateway-Release trägt eine Liste geprüfter
Versionen mit SHA-256. Das Gateway lädt die Datei erst beim Update beim Hersteller
(dresden elektronik) und schreibt nur genau diese Datei – nie eine ältere Version.

**Gesperrt bei scharfem Hausalarm:** Solange der Hausalarm (WLAN-Wächter) dieses
Heimnetzes scharf ist, lehnt GateControl das Update ab – sonst würden Zigbee-Sensoren
2 Minuten nichts melden. Im Reiter „WLAN-Wächter“ kurz unscharf schalten, aktualisieren,
wieder scharf schalten.

**Wenn etwas schiefgeht:** Schlägt das Schreiben fehl, läuft deCONZ mit der alten
Firmware weiter – später noch einmal versuchen. Antwortet das Modul gar nicht mehr:
den Pi bzw. den Stick 10 Sekunden stromlos machen, dann noch einmal „Firmware
aktualisieren“ (das Modul wartet im Bootloader). Haben sich Kanal oder Netz geändert und
Geräte melden sich nicht zurück: die Sicherung in Phoscon unter Gateway › Backup
einspielen. Andere Sticks (zigbee2mqtt): GateControl zeigt nur die Version – für ein
Update das Werkzeug des Herstellers nehmen.

Im Aktivitätsprotokoll stehen jeder Start (mit Person und Version), das Ergebnis, eine
Sperre durch den Hausalarm und jeder Download einer Sicherung.

### Lampe zurücksetzen (Touchlink)

**Wofür:** Eine Lampe aus einem anderen Zigbee-Netz (Hue-Bridge, IKEA-Gateway …) zu
diesem Gateway holen – ohne sie fünfmal aus- und einzuschalten. Geht mit deCONZ und mit
zigbee2mqtt, mit vielen Lampen (Philips Hue, IKEA, Ledvance/Osram, Innr), meist nicht
mit Sensoren, Schaltern und Tuya-Geräten. Braucht Gateway **1.62.0** oder neuer.

1. Zigbee-Karte → **„Lampe zurücksetzen (Touchlink) …“**.
2. Lampe höchstens **50 cm** neben das Gateway halten (oder das Gateway zur Lampe
   bringen), einschalten, andere Lampen in der Nähe ausschalten.
3. **„Suchen“** – etwa 15 Sekunden (zigbee2mqtt bis zu 2 Minuten). Die Liste zeigt die
   Lampen mit Signalstärke, die stärkste oben. Lampen, die schon zu diesem Gateway
   gehören, erscheinen nicht.
4. Erst **„Blinken lassen“**, dann **„Zurücksetzen“** – so triffst du sicher die
   richtige Lampe. Zurücksetzen löscht ihre Einstellungen im alten Netz.
5. Danach öffnet das Gateway das Netz von selbst für **60 Sekunden** – ein eigener
   Klick auf „Anlernen starten“ ist nicht nötig. Die Lampe blinkt kurz und erscheint in
   Smart Home.

Touchlink hat absichtlich eine sehr kurze Reichweite – so kann niemand von draußen
deine Lampen zurücksetzen. Jedes Zurücksetzen steht im Aktivitätsprotokoll.

### Zigbee-Diagnose

**Wofür:** Wenn ein Schalter „manchmal“ nichts schaltet oder ein Bewegungsmelder die
Lampen oft nicht einschaltet: Die Diagnose zeigt, wie gut das Zigbee-Netz läuft, welche
Geräte Probleme haben und warum – mit einer konkreten Empfehlung zu jedem Befund.
Nur für Administratoren, im Reiter **„Funk“** unter den Karten. Braucht Gateway
**1.67.0** oder neuer (sonst steht dort „ab Gateway 1.67.0“).

**Ehrlich vorweg:** deCONZ (Phoscon) gibt die Signalqualität einzelner Verbindungen
(LQI/RSSI) und die Nachbartabellen über seine Schnittstelle nicht heraus. Mit deCONZ
arbeitet die Diagnose deshalb mit „zuletzt gesehen“, erreichbar und Aussetzern,
Batterie, den Ereignissen in Echtzeit und dem Zustand des Gateways. Mit **zigbee2mqtt**
gibt es zusätzlich die Verbindungsqualität je Gerät und eine echte Netzwerkkarte.

Was du siehst:

- **Gesamtnote** von 0 bis 100 (gut, mäßig, schlecht) mit den Kennzahlen „Geräte
  erreichbar“, „Aussetzer in 24 h“, Kanal mit Vorschlag und deCONZ-Neustarts in 7 Tagen.
  Ein Klick auf eine Kennzahl springt zum passenden Teil. Das Gateway rechnet alle
  15 Minuten neu, **„Neu prüfen“** sofort.
- **Befunde und Empfehlungen**, Rot zuerst – z. B. „Router jeden Tag zur gleichen Zeit
  weg“ (Lampe am Wandschalter), „Viele Aussetzer“, „Kein fester Router in Wintergarten“,
  „WLAN liegt auf dem Zigbee-Kanal“, „USB-3-Gerät direkt am Pi“, „Unterspannung am Pi“
  oder „Kette … läuft am Server“. Dazu die passenden Knöpfe: „Gerät ansehen“,
  „Neu koppeln …“, „Kette öffnen“, „Kanal wechseln …“.
- **Raumansicht** (deCONZ): die Geräte nach Raum mit Ampel und „R“ für Router. Räume
  und Namen kommen aus dem Smart-Home-Plugin, sonst die Namen aus deCONZ. Es gibt
  keine Verbindungslinien, weil deCONZ nicht verrät, wer über wen funkt. Das Bild zeigt
  trotzdem das Wichtigste: Hat jeder Raum mit Batteriegeräten einen Router, der immer
  Strom hat?
- **Netzwerkkarte** (zigbee2mqtt): Linien nach Verbindungsqualität gefärbt (gut ab LQI
  130, mäßig 60–129, schwach unter 60), Endgeräte gestrichelt an ihrem Router.
  **„Karte neu aufnehmen“** – höchstens alle 10 Minuten, weil die Abfrage selbst
  Funkverkehr erzeugt.
- **Geräteliste**, sortiert nach Zustand, filterbar nach Raum und Art. „Aussetzer“
  zählt, wie oft ein Gerät in 24 Stunden von erreichbar auf nicht erreichbar gefallen
  ist. Ein Klick auf ein Gerät zeigt den **Verlauf über 7 Tage** (ein Kästchen je
  Stunde) – so fallen Muster wie „jede Nacht weg“ auf.
- **Funkkanäle und WLAN:** die Zigbee-Kanäle 11–26 und darüber die WLAN-Netze, die das
  Gateway empfängt – nur Kanal, Breite und Stärke, **keine Netznamen und keine
  Adressen**. Gemessen wird alle 6 Stunden und mit **„WLAN neu messen“**. Hat der Pi
  kein eingebautes WLAN, steht dort „WLAN der Umgebung nicht messbar“.
- **Störquellen am Gateway:** USB-3-Geräte, Unterspannung, WLAN des Pi, deCONZ-Neustarts,
  Firmware des Funkmoduls, Verbindung zum Funkmodul und Bluetooth. Auf NAS oder Linux
  fehlen die Zeilen, die dort nicht messbar sind.

**Kanal wechseln (geführt, nie automatisch):** deCONZ sagt einen Kanalwechsel nur den
Routern an. Batteriegeräte (Schalter, Bewegungsmelder) schlafen und müssen sich den
neuen Kanal selbst suchen – manche schaffen das nicht (bekannt bei älteren Aqara/Xiaomi
und einigen Tuya-Geräten) und müssen neu gekoppelt werden. Oft ist es einfacher, den
**WLAN-Router auf Kanal 1, 6 oder 11** zu stellen; das kostet keine Kopplung.

1. **„Kanal wechseln …“** zeigt den jetzigen und den vorgeschlagenen Kanal (mit deCONZ
   nur **11, 15, 20 oder 25** – andere nimmt deCONZ nicht an) und wie viele Router und
   Batteriegeräte betroffen sind.
2. **Jetzt** oder **heute Nacht um 03:00** wählen. Eine Sicherung des Zigbee-Netzes
   entsteht immer vorher. Häkchen setzen, **„Wechsel planen“**.
3. Der Fortschritt zeigt Sicherung, Ansage an die Router, Umstellen und wie viele Geräte
   sich zurückmelden. Das Fenster zu schließen ist gefahrlos.
4. Die **Nachkontrolle** läuft 24 Stunden und listet Geräte, die nicht gefolgt sind –
   je mit **„Neu koppeln …“** (öffnet das Netz für 3 Minuten; Name, Raum und Ketten
   bleiben erhalten). **„Zurück auf Kanal …“** ist derselbe Wechsel in die andere
   Richtung.

Gesperrt ist der Wechsel, solange der **Hausalarm scharf** ist (Zigbee-Melder wären
einige Minuten stumm), während eines **Firmware-Updates** und wenn **deCONZ nicht
läuft**. Ein für 03:00 geplanter Wechsel wird kurz vorher noch einmal geprüft; geht er
dann nicht, kommt eine Mitteilung und er entfällt. Mit zigbee2mqtt gibt es nur die
Empfehlung und diese Anleitung – je nach Stick müssen nach einem Wechsel alle Geräte
neu gekoppelt werden. Start, Sperre, Abbruch und Ergebnis stehen im Aktivitätsprotokoll.

**Mitteilungen (Thema „Zigbee-Funk“):** für Administratoren standardmäßig an, unter
Benachrichtigungen › Regeln einstellbar:

- Gerät nicht mehr gesehen – Router nach 1 Stunde, Batteriegeräte nach dem Doppelten
  ihres üblichen Meldeabstands (mindestens 25 Stunden).
- Router ist täglich zur gleichen Zeit lange weg („Wandschalter?“) – einmal, nicht jeden Tag;
  nach 7 Tagen ohne diesen Befund wieder. Kurze Aussetzer täglich zur gleichen Zeit (oder weg,
  während andere Router im selben Raum erreichbar waren) melden sich milder als „Router mit
  täglichen Aussetzern“ – eher eine schwache Funkverbindung. Ein Gerät gilt erst nach 10 Minuten
  am Stück als weg; WLAN-Scan, Sicherung und Neustarts des Gateways zählen nicht mit.
- deCONZ ist neu gestartet oder das Funkmodul war getrennt.
- Unterspannung am Pi.
- Nach einem Kanalwechsel: Geräte, die nicht gefolgt sind (nach 30 Minuten und nach
  24 Stunden), und ein geplanter Wechsel, der nicht ausgeführt werden konnte.

„Batterie schwach“ kommt weiter vom Smart-Home-Plugin und nicht doppelt.

**Zeitleiste „Was ist passiert?“:** Das Gateway merkt sich 48 Stunden lang, was die
Zigbee-Geräte gemeldet haben (nur auf dem Gateway, höchstens 5000 Einträge). Das
Smart-Home-Plugin zeigt daraus je Logikkette, ob der Auslöser ankam, die Kette auslöste
und das Gerät reagierte. GateControl holt die Einträge nur, wenn du sie ansiehst.

**Was technisch nicht geht:** Signal je Gerät und Netzwerkkarte mit Linien bei deCONZ,
die Auslastung der Zigbee-Kanäle messen (andere Störer wie Babyphone oder Mikrowelle
sieht die Kanal-Ansicht nicht), Sendeleistung, und eine Garantie, dass alle Geräte einem
Kanalwechsel folgen – die gibt es bei keinem Zigbee-System.

## WLAN-Wächter (Hausalarm)

**Wofür:** Das Gateway merkt, wenn WLAN-Geräte wie Kameras vom Netz getrennt
werden – durch einen Deauth-Angriff, einen Störsender oder einen Stromausfall –
und warnt sofort am Handy. Die Meldung kommt im Thema **„Hausalarm“** der
Benachrichtigungen.

**So schaltest du ihn ein:**

1. „Gateways“ → dein Gateway → Reiter **„WLAN-Wächter“**.
2. Schalter „Ausfall-Wächter“ an.
3. Unter „überwachte Geräte“ die Kameras ankreuzen (höchstens 16). Die Liste
   kommt aus dem Netzwerk-Wächter – der muss an sein.
4. „Alarm ab“ wählen: 2 Geräte (Standard), 3 Geräte oder alle.

**Welches Gerät ist welches?** Unter jedem Namen steht die **MAC-Adresse** des
Geräts, z. B. „Ring · aa:bb:cc:00:00:11 · Lernphase Tag 1 von 7“, mit
„Kopieren“ daneben. Viele Hersteller-Apps zeigen diese Adresse auch – die
Ring-App etwa unter „Gerätezustand“. Vergleiche beide und gib dem Gerät mit
**„Umbenennen“** einen Namen, den du wiedererkennst. Der Name gilt im ganzen
Heimnetz: in der Geräteliste „Netzwerk“, im Reiter „WLAN-Wächter“, im Protokoll
und in den Hausalarm-Mitteilungen. Ein leerer Name setzt auf den Hostnamen
zurück. Steht „private Adresse, kann sich ändern“ dabei, verwendet das Gerät
eine zufällige Adresse; sie kann sich nach einem Neustart oder neuen Verbinden
ändern. IP-Adressen zeigt der Reiter nicht.

**Was passiert:** Das Gateway prüft die Geräte alle 15 s (Nachbartabelle,
Unicast-ARP, ein Ping). Ein Gerät gilt nach 3 Prüfungen ohne Antwort (≈ 45 s)
als weg. Sind so viele Geräte wie bei „Alarm ab“ innerhalb von 60 s weg, kommt
der Alarm **„mittel“** („Mehrere Geräte nicht erreichbar“) mit der vermuteten
Ursache: Ist auch der Router weg, steht „Router oder Strom“ da, sonst
„Funkstörung oder Access Point“. Ein einzelnes Gerät, das weg ist, steht nur im
Ereignisprotokoll. Sind alle Geräte 60 s lang wieder da, kommt eine lautlose
**Entwarnung** mit Dauer.

**Alarm „hoch“** gibt es mit dem Funk-Sensor (USB-WLAN-Stick am Pi, Stufe 2):
Sieht er eine Deauth-Flut und ist zugleich ein überwachtes Gerät weg (± 2 Min.),
klingelt der Alarm „hoch“ auch bei „Nicht stören“. Eine Flut allein ergibt
„mittel“ („Deauth-Angriff, Geräte noch verbunden“).

**Funk-Sensor einrichten:**

1. Einen USB-WLAN-Stick mit **MediaTek MT7601U** (nur 2,4 GHz, ca. 5–10 €) an den
   Pi stecken, am besten mit kurzem Verlängerungskabel. Der Pi muss per Kabel am
   Netz hängen. Das Gateway erkennt den Stick im Betrieb; die Karte „Funk-Sensor“
   zeigt Chip, Band und ob der Monitor-Modus geht. Andere Sticks mit
   Monitor-Modus gehen auch, Realtek-Sticks meist nicht („Stick ungeeignet“).
2. Schalter „Funk-Sensor“ an. Er sucht zuerst die eigenen Netze: die, in denen
   die überwachten Geräte des Ausfall-Wächters hängen. Fremde Netze der
   Nachbarschaft zeigt die Seite nie, und keine Adressen – nur Name und Band.
3. Unter „Netz“ wählen, welche Netze er bewacht (keins gewählt = automatisch die
   Netze der überwachten Geräte), „Neu suchen“ nach einem Router-Wechsel.
4. „Kanal“: „Dem Netz folgen“ (Standard) oder fest. Besser im Router den Kanal
   fest einstellen.
5. „Empfindlichkeit“: Niedrig (≥ 50 Frames in 10 s oder 20 an alle, für Mesh und
   Mehrfamilienhaus), Mittel (≥ 20 bzw. 5, Standard) oder Hoch (≥ 8 bzw. 2).

Der Sensor lauscht nur und speichert keine Inhalte, nur Zähler, Kanal und
Signalstärke. Liegt die Signalstärke der Trennungs-Frames weit (≥ 15 dB) neben
der des eigenen Routers, steht „vermutlich gefälscht“ dabei. Wird der Stick
abgezogen oder hängt er, startet ihn ein Watchdog bis zu dreimal neu; danach
kommt „Funk-Sensor ausgefallen“ im Thema „Hausalarm“, ist er wieder da, eine
lautlose Entwarnung. Steht der Ausfall-Wächter auf der Synology, bleibt der
Funk-Sensor trotzdem am Pi – beides arbeitet zusammen.

**Akku-Kameras:** Neu überwachte Geräte sind 7 Tage in der Lernphase. Ein Gerät
mit Aussetzern wird markiert („Lernphase: 2 Aussetzer“) und bekommt bei der
Toleranz „Automatisch“ 90 s statt 45 s. Du kannst die Toleranz je Gerät fest
einstellen oder das Gerät abwählen.

**Wo er läuft:** Es gibt genau einen Ausfall-Wächter je Heimnetz. Hast du ein
Gateway auf der Synology und eines auf dem Pi, wähle oben „Ausfall-Wächter läuft
auf“ die Synology – dann prüft sie auch den Pi mit dem Funk-Sensor.

**Wer die Meldung bekommt:** Standardmäßig alle Admins. Unter
„Benachrichtigungen“ → „Regeln“ → „Hausalarm“ kannst du weitere Personen oder
Gruppen eintragen; der Hausalarm ist nicht nur für Admins. Die Mitteilung nennt
Gerätenamen, nie MAC-Adressen – die MAC steht nur im Reiter, den nur Admins sehen.

**Protokoll:** Jeder Ausfall, jede Entwarnung und jedes einzelne Gerät steht im
Ereignisprotokoll des Reiters, auch ohne Push. Es hält 90 Tage, höchstens 1000
Ereignisse je Gateway, nur Kennwerte.

**Plugins:** Ein Plugin mit der Berechtigung „Hausalarm-Ereignisse empfangen“
(zum Beispiel Smart Home) erfährt, wann ein Alarm „mittel“ oder „hoch“ beginnt
und wann die Entwarnung kommt – mit Stufe, Art, Gateway und der Anzahl der
Geräte, nie mit Geräteadressen oder Gerätenamen. Die Berechtigung steht im
Installationsdialog; ein Update, das sie neu braucht, fragt noch einmal.

**Grenzen:** Erkennung ist kein Schutz. Schalte im Router PMF (802.11w) und, wo
möglich, WPA3 ein und schließe das Gateway per Kabel an. Fällt das Internet zu
Hause aus, kommt keine WLAN-Warnung heraus, nur „Gateway offline“ – dort steht
dann der Hinweis „WLAN-Wächter kann nicht melden“.

## Notleitung

**Wofür:** Fällt das Festnetz aus, hält das Gateway seine Verbindung zum Server
über einen LTE- oder 5G-Router im Heimnetz. Alarme kommen weiter an. Reiter
**„Notleitung“** des Gateways, standardmäßig aus. Einrichtung, Ablauf, Kosten und
Fehlersuche: [Kapitel 8](08-notleitung.md).

## Lokale KI

**Wofür:** Ein KI-Modell im Heimnetz statt in der Cloud. Drive und Mail fassen
Dokumente und Mails damit zusammen, sortieren und schlagen Antworten vor – die
Inhalte verlassen das Haus nicht, und es kostet nichts. Dafür antwortet ein
Modell ohne Grafikkarte langsamer (Sekunden bis Minuten) und kann weniger als
die großen Cloud-Modelle; Bilder versteht es nicht (die gehen weiter an die
Cloud, wenn „Bilder senden“ an ist).

**Zwei Wege:**

- **Auf einem Gateway:** GateControl lädt das Modell auf das Gateway und startet
  es dort (Dienst „ki“ mit Ollama). Sinnvoll ab etwa 4 GB RAM; eine NAS mit 8–16 GB
  ist gut. Auf einem Raspberry Pi 3 B+ (1 GB) zeigt GateControl „zu wenig Speicher“ –
  einschalten bleibt möglich, besser ist dann der zweite Weg.
- **Vorhandener KI-Server im Heimnetz:** Läuft schon Ollama, LM Studio, vLLM, ein
  llama.cpp-Server oder LocalAI auf einem PC, leitet ein Gateway im selben Heimnetz die
  Fragen nur weiter – an genau diese eine Adresse. Am PC muss der Server im Netz
  lauschen: Ollama mit `OLLAMA_HOST=0.0.0.0`, LM Studio mit „Serve on Local Network“.

**Voraussetzungen:**

- Gateway 1.26.0+. Ist es älter, steht in der Zeile „Gateway zu alt – ab 1.26.0“.
  Grafikkarte, API-Schlüssel, Namen/IPv6 und „Verbindung testen“ brauchen Gateway
  **1.31.0**+ (vorher steht dort ein Hinweis).
- **Synology/Linux** (nur „Auf einem Gateway“): einmal die aktuelle Compose-Datei mit
  dem Dienst „ki“. Fehlt er, zeigen die Zeile „Lokale KI“ und die Einrichtung den Knopf
  „docker-compose.yml herunterladen“ – herunterladen, Projekt neu erstellen
  ([Kapitel 6](06-gateway-aktualisieren.md)). Das Ollama-Image ist ≈ 3 GB, jedes Modell
  1–6 GB.
- **Raspberry-Pi-Image:** nichts zu tun – das Image legt den Dienst selbst an, sobald
  du die lokale KI einschaltest.

**Einrichten:** Einstellungen › Erweiterungen › KI-Anbieter › „Lokale KI einrichten“:

1. „Auf einem Gateway“ oder „Vorhandener KI-Server im Heimnetz“ wählen.
2. Das Gateway wählen. Daneben stehen RAM, Kerne und ob eine Grafikkarte da ist.
   Hat es eine, erscheint **„Grafikkarte nutzen“** (siehe unten).
3. Ein Modell wählen. GateControl sagt je Gateway „empfohlen“, „passt“ oder „nicht
   empfohlen“ (zu wenig Speicher oder ohne Grafikkarte zu langsam) – wählen geht
   immer. Für den Anfang: **Llama 3.2 3B** (2 GB, schnell, gut für Zusammenfassen und
   Sortieren); auf schwacher Hardware **Llama 3.2 1B**; mit viel Speicher **Qwen 2.5 7B**
   (bessere Antworten, deutlich langsamer ohne Grafikkarte).
   Mit Grafikkarte zählt ihr Speicher: „im Grafikspeicher“ heißt schnell; mit 12 GB
   oder mehr ist **Qwen 2.5 14B** eine gute Wahl, mit 24 GB **Qwen 2.5 32B**.
   Beim KI-Server im Heimnetz: Adresse eintragen, die Art wählen (Ollama oder
   OpenAI-kompatibel), falls nötig den API-Schlüssel, dann **„Verbindung testen“** –
   GateControl zeigt die Modelle des Servers, ohne etwas zu speichern. Eines wählen.
4. „Speichern“. Auf einem Gateway lädt GateControl das Modell herunter
   („Modell wird geladen: 1,3 von 2,0 GB“, „Abbrechen“ geht jederzeit; ein späteres
   „Laden“ setzt fort).

**Adresse des KI-Servers:** mit Port, z. B.

| So | Beispiel |
|---|---|
| private IPv4-Adresse | `http://192.168.1.20:11434` |
| Name im Heimnetz | `http://ki-pc.local:11434`, `http://pc.fritz.box:1234` |
| private IPv6-Adresse (fd…/fc…) | `http://[fd00::20]:11434` |
| mit `/v1` (OpenAI-kompatibel) | `http://192.168.1.20:8000/v1` |

Das Gateway löst Namen selbst auf (`.local` per mDNS, sonst über den Router) und
verbindet sich **nur** mit Adressen im Heimnetz. Zeigt ein Name ins Internet, sagt
„Verbindung testen“: „Der Name zeigt nicht ins Heimnetz“. Einen Server im Internet
gibt es für die lokale KI nicht – dafür sind die Cloud-Anbieter da.

**API-Schlüssel:** Verlangt der Server einen (Ollama hinter einem Proxy, vLLM mit
`--api-key`, LocalAI, LM Studio oder llama.cpp mit Schlüssel), ihn ins Feld
„API-Schlüssel“ eintragen. GateControl speichert ihn verschlüsselt, zeigt danach nur
„gespeichert (…abcd)“ und gibt ihn nur dem Gateway, das weiterleitet – nie im
Protokoll, nie in der Konfiguration, die die Gateways abholen. „Schlüssel entfernen“
löscht ihn beim nächsten „Speichern“. Mit `http://` geht der Schlüssel unverschlüsselt
durchs Heimnetz – besser `https://`, wenn der Server es kann.

**HTTPS mit selbst signiertem Zertifikat:** Ein KI-Server im Heimnetz hat mit
`https://` fast immer ein Zertifikat, das er sich selbst ausgestellt hat. Das
Gateway prüft Zertifikate **immer** – statt die Prüfung abzuschalten, heftest du
das Zertifikat an:

1. Adresse mit `https://` eintragen und **„Verbindung testen“** klicken.
2. GateControl zeigt „Der Server weist sich mit einem eigenen Zertifikat aus“ mit
   dem **Fingerabdruck (SHA-256)**, Name und Ablaufdatum. Vergleiche den
   Fingerabdruck mit dem, den der KI-Server anzeigt.
3. **„Diesem Zertifikat vertrauen“** – der Test läuft noch einmal, jetzt mit
   diesem Zertifikat, und zeigt die Modelle.
4. **„Speichern“.** Ab jetzt verbindet sich das Gateway nur noch mit genau
   diesem Zertifikat; unter der Adresse steht „Angeheftetes Zertifikat“.

Erneuert der Server sein Zertifikat, meldet GateControl „Der Server zeigt ein
anderes Zertifikat als das gespeicherte“ und das Gateway verbindet sich nicht
mehr, bis du mit „Verbindung testen“ → „Neuem Zertifikat vertrauen“ →
„Speichern“ zustimmst. Hast du am Server nichts geändert, vergleiche zuerst den
Fingerabdruck. „Entfernen“ löst das Zertifikat wieder; eine neue Adresse vergisst
es von selbst. Steht dort „Gateway-Update nötig“, kann das Gateway noch kein
Zertifikat anheften – erst das [Gateway aktualisieren](06-gateway-aktualisieren.md).

**Grafikkarte nutzen** (nur „Auf einem Gateway“, nicht beim Raspberry Pi): GateControl
erkennt die Karte des Gateways (NVIDIA, AMD, Intel), ihren Treiber und – sobald der
Dienst „ki“ sie sieht – ihren Speicher. „Grafikkarte nutzen“ wählen, „Speichern“,
dann **einmal die neue Compose-Datei herunterladen** und das Projekt neu erstellen
(wie oben); erst dann sieht der Dienst „ki“ die Karte. Danach steht dort „bereit“ bzw.
„Das Modell läuft auf der Grafikkarte“.

| Wahl | Was in die Compose-Datei kommt | Was auf dem Rechner da sein muss |
|---|---|---|
| NVIDIA | die Karte für den Dienst „ki“ | NVIDIA-Treiber ab 550 **und** das NVIDIA Container Toolkit |
| AMD (ROCm) | das ROCm-Image von Ollama, `/dev/kfd` und `/dev/dri` | amdgpu-Treiber mit ROCm (`/dev/kfd`), nur x86-64 |
| Intel (experimentell) | `/dev/dri` (Vulkan) | i915- oder xe-Treiber |

Fehlt etwas, sagt GateControl es, statt die Wahl zu sperren: „NVIDIA-Treiber fehlt“,
„NVIDIA Container Toolkit fehlt“ (der Dienst „ki“ sieht die Karte nicht oder startet
nicht), „/dev/kfd fehlt (ROCm)“, „neue Compose-Datei herunterladen“. Treiber und
Toolkit installiert man auf dem Rechner selbst (z. B. Linux: Paket
`nvidia-container-toolkit`, dann `nvidia-ctk runtime configure --runtime=docker` und
Docker neu starten) – das kann GateControl nicht abnehmen. Auf einer Synology gibt es
für die meisten Modelle keine nutzbare Grafikkarte.

**Wofür die lokale KI?**

| Einstellung | Was passiert |
|---|---|
| Für alles | Alle Anfragen gehen zuerst an die lokale KI. Die Cloud antwortet nur, wenn die lokale KI nicht erreichbar ist (Gateway offline, besetzt, zu langsam, Modell fehlt) oder ein Bild verstehen muss. |
| Nur für private Inhalte | Drive-Dokumente und Mails (Plugins Drive und Mail) gehen an die lokale KI – und **nie** in die Cloud, auch wenn die lokale KI ausfällt. Alles andere wie bisher. |
| Nur als Ausweich | Alles wie bisher über die Cloud; die lokale KI springt ein, wenn das Monatsbudget aufgebraucht ist. |

„Testen: „Fasse diese Mail zusammen““ schickt eine erfundene Mail an die lokale KI und
zeigt die Antwort und wie lange sie gedauert hat. Die lokale KI kostet 0 € und zählt
nicht ins Budget; im Protokoll der KI-Anfragen steht sie trotzdem (mit „lokal“).

**Im Reiter „Funktionen“:** Die Zeile „Lokale KI“ im Bereich „Geräte im Heimnetz“
schaltet die KI auf diesem Gateway ein und aus und zeigt das Modell, die Grafikkarte
(„Grafikkarte: NVIDIA GeForce RTX 3060 (12 GB) – bereit“) und was ihr fehlt; beim
KI-Server im Heimnetz die Adresse und ob ein API-Schlüssel gesetzt ist. Der Balken oben
zeigt den Speicher: grün die Heimnetz-Funktionen, blau das Modell im Speicher; „knapp“
heißt, für weitere Funktionen bleibt wenig.

**Wenn etwas hakt:** „Dienst „ki“ fehlt“ → Compose-Datei herunterladen (siehe oben).
„nicht erreichbar“ beim KI-Server im Heimnetz → läuft der PC, lauscht der Server im
Netz, stimmt der Port? „verlangt einen (anderen) API-Schlüssel“ → Schlüssel eintragen
oder prüfen. „Der Name zeigt nicht ins Heimnetz“ → die IP-Adresse eintragen oder den
Namen im Router prüfen. Grafikkarte „wartet auf die neue Compose-Datei“ → Compose-Datei
herunterladen und das Projekt neu erstellen. Das Aktivitätsprotokoll meldet „Lokale KI antwortet nicht“
höchstens einmal pro Stunde.

## Zwischenspeicher

**Wofür:** Hält App-Updates, Dateien und Fotos (über das Drive-Plugin) im
Heimnetz bereit. Apps im Heimnetz laden sie dann in voller LAN-Geschwindigkeit.
Wer was sehen darf, prüft weiterhin der Server.

Ab GateControl 1.249.0 liegen dort auch die **Vorschaubilder** (Drive 1.24.0+):
die kleinen Bilder der Foto- und Dateilisten. Zu Hause bauen sich die Listen in
der App dann sofort auf. Vorschaubilder sind klein (meist unter 40 KB), zählen
aber zur Höchstgröße. Sie gehören zur Art ihrer Datei (Drive oder Fotos) –
wer „Fotos“ ausschaltet, schaltet auch deren Vorschaubilder aus.

**Voraussetzungen:**

- Gateway 1.22.0+.
- Ein Ordner für die Dateien:
  - **Synology / Linux:** `gateway-cache` neben der Compose-Datei. Die
    Compose-Datei muss ihn einbinden (`${GC_CACHE_DIR:-./gateway-cache}:/cache`)
    und der Ordner muss existieren. Ältere Compose-Dateien haben das nicht – siehe
    [Kapitel 6](06-gateway-aktualisieren.md).
  - **Raspberry Pi:** am besten ein USB-Datenträger. Trage in `settings.txt`
    `CACHE_DIR=<Ordner auf dem USB-Datenträger>` ein und starte neu. Ständiges
    Schreiben nutzt die SD-Karte ab.
- Port 8443 im Heimnetz ist frei.

**Einschalten:** Reiter „Zwischenspeicher“ → „Zwischenspeicher einschalten“.
Unter „Was zwischengespeichert wird“ wählst du die Arten (Drive, Fotos,
App-Updates, Tresor-Dateien), unter „Speicher“ die Höchstgröße.

**Prüfen:** Der Zustand ist „aktiv“. Steht dort „Ordner nicht beschreibbar“,
fehlt der Ordner oder die Compose-Zeile ([Kapitel 7](07-faq.md#zwischenspeicher-ordner-nicht-beschreibbar)).

**In der Android-App:**

- **„Offline verfügbar“ (Drive):** Die App behält von markierten Dateien und
  Ordnern eine Kopie auf dem Handy, die auch ohne Verbindung öffnet. Zu Hause
  lädt sie die Kopien aus dem Zwischenspeicher, unterwegs über den Server.
  Ändert sich eine Datei, wird die Kopie erneuert. In den Drive-Einstellungen
  der App stehen „Speicher für Offline-Dateien“ (Standard 2 GB) und
  „Offline-Dateien nur im WLAN laden“. Auch Tresor-Dateien, -Ordner oder
  ein ganzer Tresor lassen sich offline halten: auf dem Handy liegt dann nur
  der verschlüsselte Inhalt, geöffnet wird wie immer erst nach dem
  Entsperren und nur im Arbeitsspeicher – auch ohne Verbindung. Wird das
  Gerät aus dem Tresor entfernt oder meldest du dich ab, löscht die App diese
  Dateien.
- **App-Updates:** Die direkt geladene App (nicht die aus Google Play) lädt ein
  Update zu Hause vom Gateway. Sie prüft Prüfsumme und App-Signatur, bevor
  Android die Installation anbietet. Ist das Gateway nicht erreichbar, lädt
  sie es wie bisher aus dem Internet.

## Statusseite im Heimnetz

Jedes Gateway hat im Heimnetz eine eigene kleine Seite:
`http://<Adresse des Gateways>:8642` (Raspberry-Pi-Image zusätzlich
`http://<Name>.local` – nicht, solange „Für Amazon Alexa freigeben“ an ist: dann gehört
Port 80 Phoscon). Vor der Einrichtung gibst du dort Serveradresse und
Einrichtungscode ein ([Kapitel 3](03-gateway-einrichten.md#die-einrichtungsseite-des-gateways)).
Danach zeigt sie nur noch den Zustand: mit welchem Server das Gateway
verbunden ist, den letzten Kontakt, ob der VPN-Tunnel steht, die Version und
die Adresse im Heimnetz. Eingaben nimmt sie dann nicht an, und Schlüssel oder
Zugangsdaten zeigt sie nie. Aus dem Internet und über den Tunnel ist sie nicht
erreichbar.

**Ausschalten:** Reiter „Funktionen“ → „System“ → „Statusseite im Heimnetz“
(Standard: an). Ausgeschaltet schließt das Gateway den Port. Zwei Dinge bleiben
trotzdem erreichbar, sonst käme man nicht mehr an das Gateway heran: die
Einrichtung (solange es keine Zugangsdaten hat) und die Code-Eingabe nach
„Zugang erneuern“ ([Kapitel 3.7](03-gateway-einrichten.md#37-gateway-verwalten)).

Bei einem älteren Gateway ist der Schalter ausgegraut – es kennt die Seite
noch nicht. Nach einem Update des Gateways wirkt er.

**Prüfen:** Im Browser im Heimnetz `http://<Adresse des Gateways>:8642` öffnen:
eingeschaltet zeigt die Seite „Verbunden“, ausgeschaltet antwortet dort nichts.

### Statusseite im VPN

Dieselbe Statusseite gibt es auf Wunsch auch aus dem VPN, nur lesbar und per
HTTPS: `https://<Name des Gateways>.<Geräte-Bereich>:8643`, zum Beispiel
`https://gw-keller.geraete.vpn.example.com:8643`. Standard: aus.

**Voraussetzungen:** Gateway ab Version 1.42.0 und das Geräte-Zertifikat für
dieses Gateway (Einstellungen › VPN & Netzwerk › Zertifikat für die Namen › an
Geräte weitergeben, dieses Gateway anhaken). Das Gateway braucht außerdem einen
Namen im VPN.

**Einschalten:** Reiter „Funktionen“ → „System“ → „Statusseite im VPN (HTTPS)“.
Läuft sie, steht dort der Knopf **Im VPN öffnen**. Er öffnet die Seite in einem
neuen Tab. Anmelden musst du dich dort nicht: Der Knopf bringt ein einmaliges,
kurz gültiges Ticket mit. Die Anmeldung ist deine Anmeldung bei GateControl. Ohne
diesen Knopf zeigt die Seite nur einen Hinweis. Die Sitzung endet 30 Minuten
nach dem letzten Abruf, spätestens nach 8 Stunden, oder mit „Abmelden“.

Aus dem VPN zeigt die Seite nur den Zustand. Einrichten und einen neuen Code
eingeben geht weiter nur im Heimnetz. Die Seite im Heimnetz bleibt, wie sie ist.

Weiter mit [Kapitel 6: Bestehendes Gateway aktualisieren](06-gateway-aktualisieren.md).
