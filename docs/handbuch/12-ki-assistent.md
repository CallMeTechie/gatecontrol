# 12. KI-Assistent

[← Fernwartung per SSH](11-fernwartung-ssh.md) · [Inhaltsverzeichnis](README.md)

Der **KI-Assistent** beantwortet Fragen zu GateControl. Er schlägt im Handbuch
nach und sieht nach, was auf deinem Server und deinen Gateways los ist. Zum
Beispiel: „Laufen Zertifikate bald ab?“ oder „Warum meldet er den Router
täglich weg?“

> **Stand dieser Version:** Er kann **nur nachsehen und erklären**, nichts
> ändern. Nach der Installation ist er **aus**. Nur Administratoren sehen ihn.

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
- **Er ändert nichts.** Bittest du ihn darum, sagt er dir, wo du es selbst tust.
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
