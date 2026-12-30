# 12. KI-Assistent

[← Fernwartung per SSH](11-fernwartung-ssh.md) · [Inhaltsverzeichnis](README.md)

Der **KI-Assistent** beantwortet Fragen zu GateControl. Er schlägt im Handbuch
nach und sieht nach, was auf deinem Server und deinen Gateways los ist. Zum
Beispiel: „Laufen Zertifikate bald ab?“ oder „Warum meldet er den Router
täglich weg?“

> **Gut zu wissen:** Von selbst ändert er **nichts**. Du kannst ihm erlauben,
> Änderungen vorzuschlagen. Ausgeführt wird erst, wenn du einen Plan freigibst.
> Nach der Installation ist beides **aus**. Nur Administratoren sehen ihn.

## Was du brauchst

- einen Schlüssel (API-Key) bei **einem** dieser Anbieter: Claude (Anthropic),
  ChatGPT (OpenAI), Gemini (Google) oder OpenRouter,
- ein Guthaben oder eine Zahlungsart bei diesem Anbieter. Ein Abo für die
  Chat-App des Anbieters reicht meist nicht, der Schlüssel wird getrennt
  abgerechnet.

Die lokale KI aus [Kapitel 5](05-funktionen.md#lokale-ki) kann den Assistenten
noch nicht antreiben.

## Einschalten

### Schritt 1: Schlüssel hinterlegen

1. Öffne **Einstellungen → Erweiterungen → KI-Anbieter**.
2. Klicke bei deinem Anbieter auf **„Verwalten“**, füge den Schlüssel ein und
   klicke auf **„Testen“**.
3. Schalte den Anbieter ein.

**Prüfen:** In der Zeile des Anbieters steht „Verbunden“.

### Schritt 2: Assistenten einschalten

1. Öffne **Einstellungen → Erweiterungen → KI-Assistent**.
2. Schalte **„KI-Assistent verwenden“** ein.
3. Wähle unter **„Wer antwortet?“** Anbieter und Modell.
4. Lege unter **„Monatslimit“** fest, was er höchstens kosten darf, und klicke
   auf „Speichern“.

**Prüfen:** Oben in der Kopfzeile steht der Knopf **„KI-Assistent“**.

## Benutzen

- **Öffnen:** mit dem Knopf in der Kopfzeile oder am Griff am rechten Rand. Am
  PC rückt die Seite zur Seite. Ist das Fenster schmaler, klappt das Menü links
  auf seine Symbole zusammen. In kleinen Fenstern liegt der Assistent über der
  Seite, am Handy füllt er den Bildschirm. Dort findest du ihn auch unter
  **„Mehr“ → „KI-Assistent“**.
- **Einfahren:** mit dem Pfeil oben rechts. Am linken Rand der Leiste ziehst du
  sie breiter oder schmaler.
- **Fragen:** Schreib deine Frage und drücke die Eingabetaste. Eine neue Zeile
  machst du mit Umschalt und Eingabe. Die Beispielfragen passen zur offenen
  Seite.
- **Seite wechseln:** Das geht jederzeit, auch während er noch nachsieht. Das
  Gespräch läuft auf dem Server weiter.
- **Abbrechen:** mit dem Quadrat neben dem Eingabefeld.
- **Neues Gespräch:** mit dem Plus. Frühere Gespräche findest du auf der
  Startansicht des Assistenten.

Über der Antwort steht, wo er nachgesehen hat. Die kleinen Zahlen im Text
gehören zu den Quellen darunter. Ein Knopf unter der Antwort öffnet die passende
Seite im Portal. Er füllt nichts aus und löst nichts aus.

## Anbieter, Modell und Effort

Unten in der Leiste steht, wer antwortet. Ein Klick darauf öffnet die Auswahl.
Dieselbe Auswahl findest du in den Einstellungen.

| Auswahl | Was sie bewirkt |
|---|---|
| Anbieter | An diese Firma gehen deine Fragen. Es wird nie still auf eine andere gewechselt. |
| Modell | Größere Modelle antworten meist besser und kosten mehr. Der Preis steht darunter. |
| Effort | Wie gründlich das Modell nachdenkt. Mehr dauert länger und kostet mehr. Manche Modelle haben keinen Regler. |

**OpenRouter** ist ein Vermittler: Er leitet deine Fragen an den Hersteller des
Modells oder ein Rechenzentrum weiter. Voreingestellt nimmt GateControl nur
Firmen, die nichts speichern („Nur Anbieter ohne Datenspeicherung“). Bei manchen
Modellen findet sich dann niemand, und du bekommst eine Fehlermeldung.

## Änderungen mit Freigabe

Auf Wunsch legt der Assistent einen **Plan** vor, zum Beispiel für „Sperr diese
Seite für die Kinder“. Den Plan schreibt GateControl mit den echten Werten. Du
gibst ihn frei, dann führt ihn dein **Server** aus. Die KI ist dabei nicht
beteiligt.

### Einschalten

1. Öffne **Einstellungen → Erweiterungen → KI-Assistent**.
2. Stelle unter **„Was darf er vorschlagen?“** die gewünschten Bereiche auf
   **„Fragen“**.

| Bereich | Was er vorschlagen kann |
|---|---|
| Prüfen | Selbsttest und Zigbee-Diagnose neu starten |
| Sicherungen | Eine Sicherung anlegen, höchstens eine am Tag |
| Meldungen | Eine Fehlermeldung 7 Tage stummschalten, nie Sicherheit und Alarm |
| Namen | Geräte und Gateways umbenennen |
| DNS-Filter | Eine Seite sperren oder erlauben |
| Routen und Zertifikate | Eine Route ein- oder ausschalten, ein Zertifikat neu anfordern |
| Webadressen anlegen | Eine neue Webadresse im VPN, siehe [Einen neuen Server einrichten](#einen-neuen-server-einrichten) |
| Webadressen ins Internet öffnen | Mit Anmeldung davor, siehe [Aus dem Internet, mit Anmeldung](#aus-dem-internet-mit-anmeldung) |
| Fernzugriff einrichten | Einen neuen Server dort aufnehmen, mit deinem Schritt am Gerät |
| Handys einrichten | Das Handy einer vorhandenen Person ins VPN bringen, siehe [Ein Handy einrichten](#ein-handy-einrichten) |
| Zigbee-Funk | Den Kanal wechseln, nachts um 03:00 |

**Prüfen:** Der Assistent begrüßt dich mit „Was soll ich tun?“, und im Menü
steht **„Freigaben“**.

### Einen Plan lesen und freigeben

Jeder Schritt zeigt **Vorher**, **Nachher** und das Risiko. Namen und Adressen
sind umrandet, damit ein Gerätename nie wie ein Satz des Plans aussieht. Hat der
Assistent einen Wert selbst vorgeschlagen oder ein Ziel ausgesucht, das du nicht
genannt hast, steht das beim Schritt.

Die Knöpfe stehen unter dem letzten Schritt:

- **Ausführen:** alle Schritte.
- **Nur Schritt 1** oder **Nur die ersten Schritte …:** Der Rest wartet. Du
  kannst ihn danach mit einem eigenen Klick ausführen.
- **Ablehnen:** Es passiert nichts.
- **Anders, bitte …:** Schreib dazu, was anders sein soll. Der neue Plan ersetzt
  den alten.

Nur der Knopf zählt. „Ja, mach“ im Gespräch gibt nichts frei.

Hast du den Plan selbst in dieser Anmeldung angefragt, reicht der Klick. Am
Handy, nach einer neuen Anmeldung oder bei Plänen anderer Administratoren
bestätigst du zusätzlich mit Passkey, sonst mit dem Code deiner 2FA-App, sonst
mit dem Passwort. Ein neuer Passkey oder eine neue 2FA zählt dafür erst nach 24
Stunden, bis dahin bestätigst du wie bisher. Hast du deinen letzten Passkey oder
deine 2FA eben entfernt, lies [das hier](07-faq.md#letzten-passkey-oder-2fa-entfernt-warum-muss-ich-warten).

### Während und nach der Ausführung

- Der Plan läuft auf dem Server weiter, auch wenn du den Browser schließt.
- **Nach diesem Schritt anhalten** lässt den laufenden Schritt zu Ende gehen.
- Nach jedem Schritt prüft der Server, ob er gewirkt hat. Klappt einer nicht,
  läuft der Rest nicht. Du siehst den Grund und was hilft.
- Steht **„Bestätigung steht noch aus“** dabei, ist der Schritt ausgeführt, aber
  noch nicht nachgewiesen. Bei Zertifikaten dauert das manchmal. Sieh später auf
  der passenden Seite nach.
- **Rückgängig machen** geht, solange niemand diese Stellen seitdem geändert hat.
  Manche Schritte lassen sich nicht zurücknehmen, das steht vorher dabei.

### Die Seite „Freigaben“

Dort stehen alle Pläne: **Offen**, **Erledigt** und **Abgelaufen**. Alle
Administratoren sehen sie, aber nicht das Gespräch dahinter. Wer zuerst
entscheidet, gilt. Aus einem abgelaufenen Plan machst du mit **„Als neuen Plan
vorlegen“** einen neuen, mit frisch gelesenen Werten.

Wartet ein Plan länger als 2 Minuten, bekommst du eine Mitteilung. Das schaltest
du in den Einstellungen ab.

### Grenzen und Not-Aus

In den Einstellungen legst du fest, wie viele Schritte am Tag höchstens laufen
(voreingestellt 10) und wie lange ein offener Plan gilt (voreingestellt 24
Stunden).

**„Alles stoppen“** hält auch Überwachung und Aufträge an und bricht offene Pläne sofort ab. Ein laufender
Schritt wird noch fertig, ein für die Nacht vorgemerkter Kanalwechsel wird
abgesagt. Ließ sich etwas nicht absagen oder läuft es gerade, steht es rot
darüber. Um Änderungen
wieder zu erlauben, bestätigst du, dass du es bist.

Spielst du eine Sicherung ein, stehen danach alle Bereiche auf „Aus“. Schaltest du
den Assistenten ganz aus, bleibt „Freigaben“ im Menü, solange es Pläne gibt. So
kannst du sie weiter rückgängig machen.

**Immer gesperrt** sind Benutzer und Rechte, Schlüssel und Tresor, VPN und
Firewall, DHCP und Notleitung, Alarm und Türen und seine eigenen Einstellungen.

## Einen neuen Server einrichten

Du hast einen neuen Server im Heimnetz und möchtest ihn unter einem Namen
erreichen? Der Assistent bereitet das mit dir vor. Die Webadresse ist zuerst
**nur im VPN** erreichbar, auch wenn deine Domain eine andere Vorgabe hat.

### Was du brauchst

- Unter **Einstellungen → Erweiterungen → KI-Assistent** steht **„Webadressen
  anlegen“** auf **„Fragen“**. Nach der Installation ist es aus.
- Deine Domain steht schon unter **„Domains / Routen“** und hat ein Gateway.
- Die Adresse des Servers im Heimnetz und die Nummer (den Port), unter der dein
  Programm dort läuft.

### So geht es

1. Schreib in die Seitenleiste, was du möchtest. Zum Beispiel: „Mein neuer Server
   steht unter 192.0.2.40. Er soll unter app.example.com erreichbar sein.“
2. Es erscheint die Karte **„Neuen Server einrichten“**. Trage den Port ein. Weißt
   du ihn nicht, klicke auf **„Nachsehen, was antwortet“**. Dein Gateway probiert
   dann acht häufige Ports.
3. Klicke auf **„Plan erstellen“**. Geändert ist noch nichts.
4. Lies den Plan und klicke auf **„Ausführen“**. GateControl fragt hier **immer**,
   ob du es bist, auch wenn du dich gerade erst angemeldet hast.

**Prüfen:** Unter dem Plan steht „Alles erledigt und geprüft“ und ein Knopf, der
die Adresse öffnet. Schalte dafür das VPN ein, auch zu Hause.

> **Gut zu wissen:** Was du in die Karte einträgst, geht nicht an die KI. Den Namen
> der Webadresse kann aber jeder in öffentlichen Zertifikatslisten finden, auch
> später noch. Das gilt für jede Webadresse mit Zertifikat.

### Der Schritt am Server

GateControl hat auf dem neuen Rechner keinen Zugang. Hast du auch um ein Terminal
gebeten, hat der Plan darum einen zweiten Schritt für **dich**. Dafür stellst du
in den Einstellungen des Assistenten **„Fernzugriff einrichten“** auf „Fragen“. Der
Bereich erscheint, sobald das Plugin dafür installiert ist.

1. In der Karte vergibst du einen Namen und wählst das Konto. Voreingestellt ist
   ein eigenes Konto (`gcwartung`) ohne Administratorrechte.
2. Nach „Ausführen“ erledigt GateControl den ersten Schritt und wartet dann auf
   dich. Melde dich am neuen Rechner an und klicke auf **„Befehl anzeigen“**.
3. Kopiere die Zeile und füge sie dort ein. Der Code darin gilt 10 Minuten und nur
   einmal. Ist er abgelaufen, klicke auf **„Neuen Code erzeugen“**.
4. Du siehst, wie sich der Rechner meldet. Danach prüft GateControl alles und
   schließt den Plan von selbst ab.

Der Plan wartet 24 Stunden. Du kannst die Seite schließen und später unter
**„Freigaben“** weitermachen. Andere Pläne laufen inzwischen normal. Mit **„Hier
beenden“** hörst du auf: Was fertig ist, bleibt, ein Code wird ungültig.

> **Vorher wissen:** Der Rechner gehört danach der Person, die den Plan freigegeben
> hat. Nur sie bekommt den Befehl. Ob Administratoren ohne Zustimmung am Gerät verbinden dürfen, wählst du in
> der Karte. Im Plan steht es noch einmal.

### Aus dem Internet, mit Anmeldung

Eine Webadresse kann auch ohne VPN erreichbar sein. Der Assistent stellt dann
immer zuerst eine Anmeldung davor: Wer die Seite aufruft, bekommt einen Code an
**eine** E-Mail-Adresse, die du festlegst.

**Vorher prüfen:** GateControl kann E-Mails verschicken, und der DNS-Eintrag der
Webadresse zeigt auf deinen Server. Stelle in den Einstellungen des Assistenten
**„Webadressen ins Internet öffnen“** auf „Fragen“.

- **Neue Webadresse:** Wähle in der Karte **„Aus dem Internet, mit Anmeldung“** und
  trage die E-Mail-Adresse ein.
- **Vorhandene Webadresse:** Bitte darum, zum Beispiel „Mach haus.example.com aus
  dem Internet erreichbar“. Steht schon eine Anmeldung davor, bleibt sie.

GateControl schaltet die Anmeldung ein, prüft sie und öffnet erst danach. Lässt
sich das nicht sicher prüfen, bleibt die Adresse zu.

> **Vorher wissen:** Die Anmeldung gilt danach auch im VPN. Apps, die keine
> Anmeldeseite zeigen können, kommen dann nicht mehr hinein.

Mit **„Rückgängig machen“** ist die Adresse wieder nur im VPN erreichbar. Eine neu
angelegte wird danach entfernt.

### Rückgängig machen

**„Rückgängig machen“** entfernt nur, was dieser Plan angelegt hat, und nur,
solange es niemand verändert hat. Danach löschst du die Webadresse von Hand unter
„Domains / Routen“. Ein aufgenommener Rechner wird gesperrt, nicht gelöscht.

Ohne Anmeldung ins Internet stellt der Assistent nie etwas. Das kannst du nur
selbst tun.

## Ein Handy einrichten

Der Assistent bereitet das Handy einer Person vor, die es unter **„Benutzer“**
schon gibt. Neue Personen legt er nie an, und ihre Rechte ändert er nicht.

**Vorher:** Stelle in den Einstellungen des Assistenten **„Handys einrichten“** auf
„Fragen“. Installiere auf dem Handy die App GateControl, auf einem iPhone die App
WireGuard.

1. Schreib zum Beispiel: „Richte das Handy von Mia ein.“
2. Prüfe in der Karte die Person und wähle Android oder iPhone. Klicke auf **„Plan
   erstellen“**.
3. Lies im Plan, was das Handy danach darf. Klicke auf **„Ausführen“** und bestätige,
   dass du es bist.
4. Klicke auf **„Code anzeigen“** und scanne den QR-Code mit dem Handy. Liegt es nicht
   neben dir, kopiere den Link und schick ihn direkt an die Person.
5. Richtest du dein **eigenes** Handy ein und liest gerade darauf, tippe auf **„Auf diesem
   Handy öffnen“**. Auf einem iPhone lädst du die Datei und öffnest sie mit WireGuard.

**Prüfen:** Unter dem Schritt steht, dass das Handy der Person gehört und mit dem VPN
verbunden ist.

> **Achtung:** Öffne den Code einer anderen Person nicht auf deinem eigenen Handy. Ist die
> App dort schon eingerichtet, wird das ersetzt, und das Handy gehört danach zur anderen
> Person. GateControl fragt vorher nach.

> **Vorher wissen:** Wer den Code zuerst benutzt, bekommt den Zugang. Halte das Handy
> am besten daneben, oder schick den Link nur direkt an die Person. Er gilt 10 Minuten.
> Der QR-Code für ein iPhone bleibt danach brauchbar, bis du das Gerät sperrst.

**Kinder:** Ist die Person in einer Familiengruppe als Kind eingetragen, sagt der Plan
das und was im VPN gilt. Hat das Kind zu Hause Zeiten oder Sperren, die im VPN nicht
genauso gelten, legt der Assistent keinen Plan vor. Verbinde dann zuerst im DNS-Schutz
für VPN-Geräte das Profil des Kindes mit seinem Profil zu Hause.

Unterwegs gelten die Regeln nur, solange das VPN eingeschaltet ist.

**„Rückgängig machen“** sperrt nur dieses eine Handy.

## Er passt von selbst auf

Der Assistent kann von selbst nachsehen, ob etwas nicht stimmt, und dir sagen,
was los ist. Auf Wunsch legt er gleich einen Plan dazu vor. Geändert wird auch
hier nur, was du freigibst. Nach der Installation und nach einem Update ist das
**aus**.

### Einschalten

1. Öffne **Einstellungen → Erweiterungen → KI-Assistent**.
2. Stelle unter **„Was darf er von selbst tun?“** die gewünschten Bereiche um:
   - **Beobachten:** Er sagt dir, was los ist.
   - **Auch vorschlagen:** Er legt dazu einen Plan vor.
3. Erscheint der Hinweis „Es kommt noch kein Plan“, klicke auf **Auf „Fragen“
   stellen**. Vorschlagen darf er nur, was auch unter „Was darf er vorschlagen?“
   erlaubt ist.

| Bereich | Was ihm auffällt | Was er vorschlagen kann |
|---|---|---|
| Zertifikate | Läuft bald ab, Erneuerung gescheitert | Neu anfordern |
| Sicherungen und Speicher | Fehlt, unvollständig, Speicherziel weg, Platte voll | Sicherung anlegen |
| Gateways | Immer wieder weg, Update gescheitert | Selbsttest starten |
| Zigbee-Funk | Geräte fallen immer wieder aus | Neu messen, Kanal nachts wechseln |
| Internet | Mehrere Ausfälle | – |
| Neue Geräte im Netz | Nur Zahl und Zeit | – |

**Prüfen:** Fällt ihm etwas auf, steht am Knopf **„KI-Assistent“** eine Zahl. In
den ersten 15 Minuten nach einem Start urteilt er noch nicht.

Personen beobachtet er nie: keine Anwesenheit, keine Kindergeräte, keine
aufgerufenen Seiten.

### Eine Beobachtung lesen

Die Seitenleiste öffnet sich nie von selbst. Öffnest du sie, steht oben **„Mir
ist etwas aufgefallen“**. Klicke auf einen Eintrag. Du siehst die Erklärung, die
**Belege** und, wenn es einen gibt, den Plan.

- **Feste Regel, ohne KI** oder **Mit KI erklärt** sagt dir, wer das geschrieben
  hat. Bei der KI zeigt **„Was wurde gesendet?“** den genauen Wortlaut.
- **Ausführen** fragt bei solchen Plänen immer, ob du es bist.
- **Ist erledigt:** Du hast es selbst behoben.
- **Nicht mehr melden …:** entweder nur diese Sache für 30 Tage oder solche
  Beobachtungen nie. Wird es schlimmer, meldet er sich trotzdem. Die Mitteilungen
  von GateControl selbst bleiben. Beim Zigbee-Funk gilt „Nur diese Sache“ für
  alle Geräte dieses Gateways.
- **Dazu nachfragen …:** beginnt ein Gespräch über diese Beobachtung.

Löst sich etwas von selbst, steht es nur im Verlauf. Ein offener Plan dazu wird
zurückgezogen. Lehnst du denselben Vorschlag zweimal ab, macht er dort 30 Tage
Pause.

Alles Bisherige steht unter **„Freigaben“**, Reiter **„Beobachtungen“**: Offen,
Erledigt, Von selbst gelöst und Stumm. Die Zahl im Menü zählt nur Pläne, die auf
dich warten.

### Einen Auftrag erteilen

Aufträge haben einen eigenen Schalter: Schalte in den Einstellungen unter
**„Aufträge und Wochenbericht“** zuerst **„Aufträge“** ein. Schreib dann in die
Seitenleiste, was er im Blick behalten soll. Zum Beispiel: „Sag mir Bescheid,
wenn die Werkstatt länger als eine Stunde weg ist.“

1. Er zeigt dir auf einer Karte, wie er dich verstanden hat. Hat er ein Ziel oder
   einen Wert selbst ausgesucht, steht das deutlich dabei.
2. Stimmt es, klicke auf **„Auftrag anlegen“**. Erst dann gilt er. „Ja“ im
   Gespräch reicht nicht.
3. Stimmt etwas nicht, klicke auf **„Ändern …“** und schreib, was anders sein
   soll.

Personen beobachtet er auch im Auftrag nicht. Lehnt er so einen Wunsch ab, nimmt
er in diesem Gespräch keinen Auftrag mehr an. Beginne dafür ein neues Gespräch.

Danach prüft GateControl selbst. Das kostet nichts. Unter **„Freigaben“**, Reiter
**„Aufträge“** kannst du Aufträge pausieren, fortsetzen und löschen. Alle
Administratoren sehen sie, die Mitteilung bekommt nur, wer den Auftrag erteilt
hat.

### Der Wochenbericht

Schaltest du **„Wochenbericht“** ein, kommt er montags um 07:40. Er vergleicht
die Woche mit der davor und sagt, was ansteht. War nichts los, kommt keine
Mitteilung. Du findest alle Berichte unter **„Freigaben“**, Reiter
**„Beobachtungen“**, ganz unten.

### Wobei die KI hilft

Fast alles erledigen feste Regeln ohne KI. Sie hilft nur bei der Vermutung, woran
es liegt, und beim Text des Wochenberichts. Dabei gehen Daten hinaus, **ohne dass
jemand fragt**. Darum schaltest du das unter **„Wobei darf die KI helfen?“**
einzeln ein. Was gesendet wird, steht dort dabei.

Namen gehen dabei nie hinaus. Uhrzeiten schon, und beim Zigbee-Funk verraten sie
Gewohnheiten, etwa wann ihr schlaft. Wer das nicht möchte, lässt es dort aus.

### Ruhezeit, Budget, Grenzen

- **Ruhezeit** (voreingestellt 22 bis 7 Uhr): Er sammelt und meldet sich danach
  einmal. Alarm und andere Mitteilungen kommen wie bisher.
- **Eigenes Budget** (voreingestellt 5 €): ein Teil deines Monatslimits. Ist es
  leer, beobachtet er ohne KI weiter.
- **Grenzen:** höchstens 3 offene Vorschläge und 3 Mitteilungen am Tag, beides
  änderbar.

Der Not-Aus heißt jetzt **„Alles stoppen“** und stoppt auch Überwachung und
Aufträge. Nach dem Einspielen einer Sicherung steht alles auf „Aus“, und Aufträge
pausieren.

## Datenschutz

**Bevor etwas hinausgeht, ersetzt GateControl:**

- Namen und Anmeldenamen aller GateControl-Benutzer, auch in Gerätenamen,
- IP- und MAC-Adressen, Domains und E-Mail-Adressen.

Aus „Laptop von Kim“ wird zum Beispiel „Laptop von [Person-1]“. In der Antwort
setzt dein Server die richtigen Namen wieder ein. Schlüssel, Tokens und
Kennwörter werden ganz entfernt. Trag sie trotzdem nie in eine Frage ein.

**Trotzdem übertragen werden:**

- der übrige Text deiner Frage,
- Namen von Geräten, Räumen und Gateways. Das schaltest du mit **„Auch
  Gerätenamen ersetzen“** ab. Die Antworten werden dadurch ungenauer,
- Uhrzeiten, Zustände und Versionen.

> **Wichtig:** Namen von Menschen **ohne GateControl-Konto** kennt GateControl
> nicht und ersetzt sie nicht. Das gilt zum Beispiel für Gäste, Kinder oder ein
> Gerät namens „Annas Zimmer“. In Gerätenamen hilft **„Auch Gerätenamen
> ersetzen“**, in deiner eigenen Frage nicht. Lass solche Namen dort weg.

Meldungen, Mitteilungen und Protokolle gehen nie im Wortlaut hinaus, nur Art,
Zeit und Anzahl. Texte von Plugins, die nicht von GateControl signiert sind,
werden genauso ersetzt wie deine eigenen Eingaben.

Das Ersetzen schützt, macht die Daten aber nicht anonym. Was der Anbieter
speichert, regelt dein Vertrag mit ihm.

**Nachprüfen:** Unter jeder Antwort steht **„Das wurde gesendet“**. Dort siehst
du den genauen Wortlaut und was ersetzt wurde.

**Bereiche:** Unter **„Wo darf er nachsehen?“** schaltest du Bereiche ab.
„Personen und ihre Geräte“ ist anfangs aus. **Immer gesperrt** sind Tresor,
Mails, Chats, Standorte, Kamerabilder, Schlüssel und Tokens.

**Verlauf:** Deine Gespräche liegen verschlüsselt auf deinem Server. Nur du
siehst sie, auch andere Administratoren nicht. Sie werden nach 30 Tagen
gelöscht. Die Zahl der Tage kannst du ändern, oder du löschst sie sofort mit
**„Meinen Verlauf löschen“**. In Sicherungen sind sie nicht enthalten.

## Kosten

Der Anbieter berechnet jede Frage. GateControl zählt mit und stoppt beim
**Monatslimit**, das du selbst festlegst. Voreingestellt sind 20 €.

- Das Limit gilt nur für den Assistenten. Plugins wie Mail und Drive haben ein
  eigenes Budget unter „KI-Anbieter“. Die Seite zeigt beide und die Summe.
- Bei 80 % bekommst du eine Mitteilung. Reicht der Rest für keine Frage mehr, antwortet er
  erst ab dem 1. des nächsten Monats wieder, oder sobald du es erhöhst.
- Bei 0 € antworten nur kostenlose Modelle.
- Steht „geschätzt“ dabei, kennt GateControl den genauen Preis nicht. Maßgeblich
  ist die Rechnung des Anbieters.
- Auch eine abgebrochene oder gescheiterte Frage kann etwas kosten. Sagt der
  Anbieter nicht wie viel, zählt GateControl den höchstmöglichen Betrag.

**Sparen:** kleineres Modell, niedrigerer Effort, für ein neues Thema ein neues
Gespräch.

## Grenzen

- **Er kann sich irren.** Prüfe Wichtiges über die Quellen.
- **Er ändert nichts ohne deine Freigabe.** Ist ein Bereich aus oder gesperrt,
  sagt er dir, wo du es selbst tust.
- Ein Plan hat höchstens 5 Schritte, und es läuft immer nur einer.
- Je Frage sieht er höchstens 16-mal nach. Einen Plan oder Auftrag kann er danach
  noch vorlegen. Was eine Frage kosten darf, begrenzt dein Monatslimit.
- Befehle schreibt er nicht selbst auf, damit nichts Falsches in dein Terminal
  kommt. Er verweist auf die Quelle. Öffne sie, dort kannst du den Befehl kopieren.
- Er kennt nur, was GateControl weiß, und das Handbuch. Im Internet sucht er
  nicht.
- Es läuft immer nur eine Frage je Person. In der Stunde sind höchstens 30
  Fragen möglich, das kannst du ändern.
- Links und Bilder zeigt er aus Sicherheitsgründen nie.

## Fehlersuche

#### Der Knopf fehlt

Der Assistent ist aus, oder du bist kein Administrator. Steht auf dem Server
`GC_AI=off` in der `.env`, ist KI ganz abgeschaltet.

#### „Kein Anbieter“

Der Schlüssel fehlt, ist ungültig, oder der Anbieter ist ausgeschaltet. Öffne
**Einstellungen → KI-Anbieter** und klicke auf „Testen“.

#### „Modell nicht mehr verfügbar“

Der Anbieter hat das Modell eingestellt. Wähle unten in der Leiste ein anderes.

#### Der Anbieter antwortet nicht

Meist ist er überlastet. Deine Frage ist gespeichert. Klicke nach ein paar
Minuten auf **„Noch einmal versuchen“**. Was er eben nachgesehen hat, benutzt er
dabei weiter, bis zu 15 Minuten lang. Danach sieht er neu nach.

#### „Das Modell hat keine Antwort geschrieben“

Der Server hat schon einmal nachgefragt. Unter „Bis hierher gefunden“ stehen die
Quellen, die er gelesen hat. Klicke auf **„Noch einmal versuchen“** oder stelle
die Teile deiner Frage einzeln.

#### „Limit erreicht“

Erhöhe das Monatslimit in den Einstellungen oder warte bis zum 1. Das Handbuch
kannst du im Assistenten weiter selbst durchsuchen.

#### Er schlägt keinen Plan vor

Der Bereich steht auf „Aus“, oder der Not-Aus ist an. Beides steht unter
**Einstellungen → KI-Assistent**.

#### Ein Plan lässt sich nicht ausführen

Unter dem Plan steht der Grund. Läuft schon ein anderer Plan, warte, bis er
fertig ist. Du findest ihn unter **„Freigaben“**. Ist das Tageslimit erreicht,
erhöhe es in den Einstellungen oder warte bis morgen.

#### „… liegt nicht im Netz von …“

Eine neue Webadresse darf nur zu einem Gerät im Heimnetz des Gateways führen, zu
dem die Domain gehört. Prüfe die Adresse. Steht der Server an einem anderen Ort,
nimm eine Domain, die zum dortigen Gateway gehört.

#### „Auf Port … antwortet der Server noch nicht“

Die Webadresse ist angelegt und geschützt. Starte das Programm auf dem Server.
Läuft es nur für den Server selbst, stelle in seinen Einstellungen ein, dass es
auch im Heimnetz antwortet. Klicke dann auf **„Erneut prüfen“**.

#### „Das Gateway … ist gerade nicht erreichbar“

GateControl konnte deshalb nicht prüfen, ob der Server antwortet. Sieh nach, ob
das Gateway Strom und Internet hat. Ist es wieder da, klicke auf **„Erneut
prüfen“**. Rückgängig machen geht auch ohne Gateway.

#### „… zeigt noch nicht auf GateControl“

Trage bei deinem Domain-Anbieter für diese Webadresse die Adresse ein, die dir
GateControl unter **„SSL / Zertifikate“** zeigt. Das kann bis zu einem Tag dauern.
Bis dahin warnt der Browser. Klicke danach auf **„Erneut prüfen“**.

#### Er meldet nichts von selbst

Sieh unter **Einstellungen → KI-Assistent** nach, ob der Bereich unter „Was darf
er von selbst tun?“ an ist und ob der Not-Aus aus ist. In der Ruhezeit sammelt er
nur. Hat GateControl zu derselben Sache schon eine Mitteilung geschickt, kommt vom
Assistenten keine zweite, auch nicht mit Plan. Den Plan findest du dann an der
Zahl im Menü und unter **„Freigaben“**.

#### „Sehr viele Meldungen auf einmal“

Meist ist ein Gateway oder das Internet weg, und vieles hängt daran. Er bündelt
die Meldungen. Vorschläge und KI pausieren, bis es ruhiger ist.

#### „Der Plan hat sich geändert“

Lies ihn noch einmal, bevor du entscheidest. Freigegeben wird immer nur das, was
du gerade siehst.
