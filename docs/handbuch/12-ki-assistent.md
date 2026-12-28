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
  Seite, am Handy füllt er den Bildschirm.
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

**„Alle Änderungen stoppen“** bricht offene Pläne sofort ab. Ein laufender
Schritt wird noch fertig, ein für die Nacht vorgemerkter Kanalwechsel wird
abgesagt. Ließ sich etwas nicht absagen oder läuft es gerade, steht es rot
darüber. Um Änderungen
wieder zu erlauben, bestätigst du, dass du es bist.

Spielst du eine Sicherung ein, stehen danach alle Bereiche auf „Aus“. Schaltest du
den Assistenten ganz aus, bleibt „Freigaben“ im Menü, solange es Pläne gibt. So
kannst du sie weiter rückgängig machen.

**Immer gesperrt** sind Benutzer und Rechte, Schlüssel und Tresor, VPN und
Firewall, DHCP und Notleitung, Alarm und Türen und seine eigenen Einstellungen.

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
- Je Frage sieht er höchstens 8-mal nach.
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
Minuten auf **„Noch einmal versuchen“**.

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

#### „Der Plan hat sich geändert“

Lies ihn noch einmal, bevor du entscheidest. Freigegeben wird immer nur das, was
du gerade siehst.
