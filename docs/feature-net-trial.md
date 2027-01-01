# Netzänderung auf Probe

Eine Änderung, die den Weg zu GateControl abschneiden kann, gilt zuerst **3 Minuten auf Probe**. Drückt niemand „Passt so“, stellt der Server den alten Stand selbst wieder her. Er braucht dafür keine Seite, kein Handy und keine Anmeldung.

Code: `src/services/netTrial.js`, `src/routes/api/netTrial.js`, Tabelle `net_trials` (Migration 189), Tests `tests/net_trial.test.js`.

**Stand:** Der Dienst, die Seite und drei Stellen sind da: DNS-Server der VPN-Geräte (`network.dns`), Werbefilter ein und aus (`home.dns_switch`) und Notleitung (`home.backup_line`). Eine Probe löst nur Claude Code aus, immer nach einer Bestätigung. Die Einstellungsseiten speichern weiter sofort.

## 1. Welche Änderungen

**Aufnahme nur, wenn alles stimmt:** Die Änderung kann den Weg der Person abschneiden, ihr alter Stand besteht nur aus gespeicherten Werten, die sich vollständig zurückschreiben lassen, und **die Geräte kehren danach selbst zum alten Stand zurück**.

| Stelle | Zurückgestellt wird genau |
|---|---|
| DNS-Server für die Geräte | `custom_dns` |
| Werbefilter eines Heimnetzes ein und aus (`gateway_dns`) | `enabled`, an jedem Gateway des Heimnetzes |
| Notleitung eines Gateways (`gateway_uplink`) | `enabled`, `router`, `prefix`, `address`, `addressAuto` |
| Namen im VPN (Zone) | Basisdomain und Teil davor (`vpnNames`) |
| Adresse des Portals | `portal.base_domain`, `portal.prefix` |
| Eigene Serveradresse | `server.public_ip`, `server.public_ipv6` |
| IP-Sperre: Einstellungen, Ausnahme entfernen, Sperre von Hand | die Einstellungen, genau diese Ausnahme oder Sperre |

Zurückgeschrieben werden nur diese Werte, nie eine ganze Tabelle und nie alle Einstellungen. Danach laufen dieselben Folgen wie beim Speichern von Hand: DNS-Dienst, Webserver, Meldung an die Apps.

**Nicht auf Probe**, weil eine Rückkehr nach 3 Minuten nicht hält, was sie verspricht:

| Änderung | Warum | Stattdessen |
|---|---|---|
| Adressvergabe, Haus-Failover | Geräte behalten ihre Adresse bis zu Stunden; beide haben einen eigenen, langsameren Rückweg | fragen, mit Warnung |
| Zertifikat für VPN-Namen ausschalten oder Schlüssel tauschen | Zugangsdaten und alter Schlüssel sind danach gelöscht | fragen, „kein Rückweg“ |
| Getrennter Tunnel (Vorgabe) | Der Server stellt zurück, die Geräte nicht. Die Android-App schreibt die Vorgabe über die eigenen Werte der Person; heißt der alte Stand „keine Vorgabe“, benutzt sie danach die der Probe weiter. Windows holt die Vorgabe nicht, erzwingt aber den Modus einer gesperrten und behält ihn | noch nicht für Claude. Erst wenn beide Apps Vorgabe und eigene Werte getrennt halten |
| Funkkanal, Firmware | Geräte ziehen selbst um | fragen, mit Warnung |
| VPN oder Webserver neu starten | es gibt keinen alten Stand | fragen, mit Warnung |
| WLAN-Wächter | Er beobachtet nur und trennt niemanden | fragen, der alte Wert lässt sich normal zurücksetzen |
| Egress-Routen und andere Einstellungen, die **auf einem Gateway** wirken | Der Server kann nur zurückstellen, was er noch erreicht. Verliert das Gateway durch die Änderung sein Internet, kommt der alte Stand dort nicht an | erst, wenn das Gateway selbst zurückstellt (eigener Teil im Gateway-Repo). Bis dahin fragen, mit der Warnung „Kann nur vor Ort behoben werden“ |

**Grenze, die die Seite sagt:** Der Server ist nach 3 Minuten wieder wie vorher, ein Gerät erst, wenn es das erfährt. Für DNS:

| Gerät | Übernimmt den neuen und den alten Stand |
|---|---|
| Android-App, GateControl TV | sofort über den Push-Dienst (`config_changed`, beim Neuverbinden der Verbindung auch über `config_hash`), sonst beim nächsten Verbinden des VPN. Regelmäßig nachfragen tut die App nicht |
| Windows (Pro, Community) | ebenso, dazu fragt sie alle 5 Minuten nach, mit Push-Dienst alle 30 |
| Linux-Agent | nie, er benutzt die DNS-Server nicht |
| Gerät mit eigenen DNS-Servern, von Hand eingetragene Konfiguration | nie, dort bleibt, was eingetragen ist |

Alle Apps fragen beim Verbinden **vor** dem Aufbau des Tunnels. Findet ein Gerät wegen der neuen DNS-Server GateControl nicht mehr, hilft deshalb: VPN dort einmal aus und wieder ein. Das steht vor dem Bestätigen, ohne Verbindung und nach dem Zurückstellen auf der Seite.

Eine WireGuard-Datei oder ein QR-Code von **während** der Probe behält die DNS-Server für immer. Das steht an diesen Stellen der Geräteseite, solange die Probe läuft (`dnsTrialUntil`).

### Einstellungen eines Gateways

Code: `src/services/netTrialGateway.js`. Auf Probe geht nur, was dort unter `KINDS` mit Namen steht. Jedes Feld hat einen eigenen Schlüssel (`gateway:dns:7:enabled`); zurückgeschrieben wird genau dieses Feld.

- **Was die Person selbst ändert, bleibt.** Dasselbe Feld: Die Probe endet (`changed`), ihre Werte gelten. Ein anderes Feld derselben Einstellung: Es bleibt, und die Probe geht weiter.
- **„Passt so“** zählt erst, wenn jedes erreichbare Gateway den neuen Stand hat, mindestens aber eines. Den Stand hat es, sobald es seine Konfiguration geholt oder nach ihr gefragt und sie schon hatte (`gatewayHas`).
- **Ist das Gateway offline**, hat die Probe dort noch nicht begonnen, und die Seite sagt das (`gateway_offline`). Die 3 Minuten laufen auf dem Server trotzdem.
- **Zurückgestellt** heißt: Auf dem Server gilt der alte Stand. Hat ein Gateway ihn noch nicht bestätigt, nennt die Seite es. Es holt ihn, sobald es den Server wieder erreicht.
- **Sicherung:** Einstellungen der Gateways stehen nicht in ihr. Wird eine eingespielt, schreibt der Server vorher den alten Stand zurück.
- **Notleitung:** Solange das Gateway darüber läuft, lehnt `home.backup_line` jede Änderung ab (`on_backup_line`). Sonst schnitte sie das Gateway ab, und der alte Stand käme dort nicht an.
- **Springt die Notleitung während der Probe ein**, stellt der Server nicht zurück, solange das Gateway darüber läuft, auch nicht nach einem Neustart (`waits: 'main_line'`). Geht der alte Ersatzrouter nicht, wäre es sonst weg, bis der Hauptanschluss wieder läuft. Die Seite sagt das; „Passt so“ geht weiter, und „Trotzdem jetzt zurückstellen“ warnt vorher (`anyway`). So lange beginnt keine andere Probe. Beim Übergang ins Warten bekommt die Person einmal eine Mitteilung (`net_trial_waits`), ebenso, wenn danach zurückgestellt wurde. Nach einer Stunde steht es in der Problemliste. Eine Obergrenze gibt es nicht. Wird eine Sicherung eingespielt, bleibt die neue Notleitung stehen (`line_kept`), und die Seite sagt das.

## 2. Ablauf

`applying` → `trial` → `kept` | `returned` | `changed` | `replaced` (Sicherung eingespielt). `returning`: Die Werte sind zurück, ihre Folgen noch nicht.

1. **Vor** der Änderung wird der alte Stand in die Datenbank geschrieben. Gelingt das nicht, wird nichts geändert.
2. Die Änderung läuft über den normalen Endpunkt.
3. Ist sie durch, wird der neue Stand festgehalten, und die 3 Minuten beginnen. Die Apps bekommen dann noch einmal Bescheid: Wer den neuen Stand schon vorher geholt hat, muss ihn einmal neu holen, damit „Passt so“ zählt. Scheitert sie, wird sofort zurückgestellt. Dauert sie selbst länger als 3 Minuten, wird zurückgestellt, ohne auf sie zu warten (`too_long`), und nach ihrem Ende noch einmal geprüft: Was sie danach noch geschrieben hat, geht ebenfalls zurück. So lange nimmt diese Stelle keine neue Probe an. `change()` darf erst enden, wenn der Endpunkt wirklich fertig ist.
4. „Passt so“ → `kept`. Frist vorbei oder „Jetzt zurückstellen“ → `returned`.

Zurückgestellt wird in zwei Schritten: zuerst die Werte in der Datenbank, in einem Zug mit dem neuen Zustand, dann ihre Folgen. So gilt der alte Stand auch dann, wenn der Server zwischen beiden ausfällt.

## 3. Wer darf was

| | „Passt so“ | „Jetzt zurückstellen“ |
|---|---|---|
| Die Person, die die Änderung bestätigt hat | ja | ja |
| Andere Administratoren | nein | ja |
| Claude, API-Schlüssel, der Rechner, auf dem Claude arbeitet | nie | nie |

- „Passt so“ braucht eine Anmeldung im Browser, aber keinen zweiten Passkey. Die Änderung selbst ist schon bestätigt. Der Knopf beweist nur, dass die Person den Server noch erreicht.
- **Der Beweis muss den richtigen Weg nehmen:** Betrifft die Änderung das VPN (DNS, Tunnel, Namen), zählt „Passt so“ nur aus dem VPN. Sonst sagt die Seite: „Öffne diese Seite über das VPN.“ Wer über Mobilfunk drückt, würde sonst etwas bestätigen, das er gar nicht geprüft hat.
- **Die App muss den neuen Stand schon haben:** „Passt so“ zählt erst, wenn das Gerät seine Einstellungen seit Beginn der Probe geholt hat (`GET /client/config`, `/client/config/check` oder `/client/split-tunnel`). Sonst sagt die Seite: „Verbinde das VPN einmal neu.“ (`not_fetched`). Ein Gerät ohne GateControl-App holt nichts, von dort zählt es nie (`no_app`). Ebenso wenig von einem, das die Änderung gar nicht übernimmt: der Linux-Agent und Geräte mit eigenen DNS-Servern (`not_affected`).
- Gibt es die Person nicht mehr, bekommen die übrigen Administratoren die Mitteilungen. Bestätigen kann dann niemand, es stellt sich zurück.
- Verlängern gibt es nicht.

## 4. Wenn etwas dazwischenkommt

| Fall | Was geschieht |
|---|---|
| **Seite nicht erreichbar** | Rückkehr zur Frist. Die Seite zeigt vorher die Uhrzeit („stellt sich um 14:05 zurück“), zählt ohne Verbindung weiter und versucht es immer wieder. |
| **Neustart, Frist läuft noch** | Die Frist läuft weiter, sie beginnt nicht neu. |
| **Neustart, Frist vorbei** | Die alten Werte stehen in der Datenbank, **bevor** beim Start die Konfiguration des Webservers entsteht (`export-caddy-config.js` in `entrypoint.sh`). Die übrigen Folgen kommen, sobald die Dienste laufen. |
| **Absturz während der Änderung** (`applying`) | Beim Start sofort zurück, ohne die Frist abzuwarten. |
| **Server startet nicht mehr** | Der Schritt vor dem Start greift bei jedem Startversuch. Gegen einen Fehler, der schon davor abbricht, hilft er nicht. |
| **Uhr springt** | Es zählt die Zeit seit dem Start der Maschine, die nicht springt, auch über einen Neustart von GateControl hinweg. Nur wenn die Maschine selbst neu gestartet ist (`boot_id`), zählt einmal die Uhrzeit; liegt der Beginn dann in der Zukunft, wird sofort zurückgestellt. |
| **Zweite Änderung auf Probe** | Schon beim Vorlegen abgelehnt (`trial_running`, mit Uhrzeit). War sie schon vorgelegt, lässt sie sich erst nach der Probe bestätigen. Es gibt immer nur eine Probe auf dem ganzen Server. |
| **Jemand ändert dieselbe Stelle von Hand** | Seine Änderung gilt. Die Probe endet mit `changed`, zurückgestellt wird nichts mehr, und die Person bekommt eine Mitteilung. Verglichen werden genau die Werte aus Abschnitt 1. |
| **Jemand ändert dieselbe Stelle, während die Änderung noch ausgeführt wird** (`applying`, meist unter einer Sekunde) | Was die Änderung schreibt, ist gekennzeichnet (`settings.onSet`), alles andere ist von Hand. Schrieb die Person zuletzt, gilt ihr Wert, es gibt keine Probe (`changed`), und sie hört davon. Schrieb die Änderung danach noch einmal, geht die Probe auf den Wert der Person zurück, nicht auf den älteren. Nur nach einem Absturz während der Änderung ist das nicht mehr bekannt, dann gilt der Stand davor. |
| **Jemand ändert dieselbe Stelle, nachdem eine zu lange Änderung zurückgestellt ist** | Sein Wert bleibt, auch wenn die hängende Änderung doch noch endet und selbst noch schreibt. |
| **Jemand ändert etwas anderes** | Stört nicht und bleibt erhalten. |
| **Rückkehr gelingt nicht** (z. B. DNS-Dienst startet nicht, Datenbank nimmt nichts an) | Es wird alle 30 Sekunden weiter versucht, bis es klappt. Eine Folge, die länger als 30 Sekunden braucht, gilt als gescheitert und hält nichts auf. Die Person bekommt einmal eine Mitteilung; sind nur die Folgen offen, steht es auch in der Problemliste. |
| **Sicherung während der Probe** | Enthält für diese Stelle den Stand vor der Probe, außer jemand hat sie inzwischen von Hand geändert. So landet nichts Ungeprüftes in einer Sicherung. Eine Probe verhindert nie eine Sicherung. |
| **Sicherung einspielen** | Beendet die Probe ohne Rückkehr. Es gilt, was eingespielt wurde. Während die Änderung noch ausgeführt wird, ist Einspielen gesperrt (409 `trial_running`). |
| **Älterer Server nach einem Zurückgehen** kennt die Stelle nicht | Er stellt trotzdem zurück: Welche Einstellungen es sind, steht im gespeicherten alten Stand. |
| **Datenbank gesperrt** | Zurückstellen, Protokoll und Mitteilung werden nachgeholt, ebenso die Nummer der Probe an der Anfrage. Bis dahin findet die Seite sie über die laufende Probe. |
| **„Alles stoppen“, Zugang aus oder entfernt** | Die Probe läuft weiter und stellt sich zurück. „Passt so“ geht weiterhin. |
| **Update des Servers** | Wie ein Neustart. |

## 5. Was Claude sieht
`gc_wait` antwortet `on_trial` mit der Uhrzeit (`until`), danach `done`, oder `failed` mit dem Grund am Schritt: `trial_returned`, `trial_returned_now`, `trial_replaced`, `trial_too_long`, `trial_running`; `trial_changed` (auch wenn eine zu lange Änderung von Hand überholt wurde) ergibt `needs_attention`. Der Schritt läuft neben den anderen her und hält nur seine Stelle. Startet der Server neu, wartet die Anfrage weiter auf dieselbe Probe. So eine Änderung steht immer allein in einer Anfrage. Nach „Passt so“ gibt es wie üblich „Rückgängig“, das wieder auf Probe läuft.

## 6. Mitteilungen und Protokoll
Mitteilung bei Beginn, bei `returned`, bei `changed` und wenn das Zurückstellen nicht gelingt. Sie führt zur Seite der Anfrage. Die Anfrage selbst meldet das Ende nicht noch einmal. Im Aktivitätsprotokoll steht jeder Wechsel mit der Stelle, ohne die Werte.

## 7. Die Seite
Es ist die Seite der Anfrage (`/settings/mcp/requests/<id>`, `public/js/claude-code.js`), die dafür `trial` bekommt. Sie fragt alle 2 Sekunden nach. Die Uhr läuft im Browser weiter, auch ohne Verbindung.

| Zustand | Wann |
|---|---|
| Vorher: „Gilt zuerst 3 Minuten auf Probe“ | die Anfrage wartet auf die Bestätigung |
| „Funktioniert alles?“, „Passt so“ frei | dieses Gerät ist im VPN und hat den neuen Stand geholt |
| „Verbinde dich mit dem VPN“ | `not_in_vpn` |
| „Verbinde das VPN einmal neu“ | `not_fetched` |
| „Keine Verbindung zu GateControl“, ohne Knöpfe | der Server antwortet nicht |
| „Der alte Stand gilt wieder“ | vorbei; `changed` und `replaced` sagen, was jetzt gilt |

Dazu kommen Texte für `no_app`, `not_affected`, `not_yours` und `same_computer`, für das Ende, solange die Anfrage noch nicht abgeschlossen ist (`kept`, `changed`, `replaced`, `returned`), und für ein Zurückstellen, das hängt (`stuck`). Läuft die Anmeldung ab, führt sie auf diese Seite zurück. Auf der Seite des Rechners steht eine laufende Probe oben.

## 8. Für den Code
```
const trial = await netTrial.run({ place: 'vpn_dns', userId, source: 'claude', change: async () => { … } });
```
- `userId` ist die Person, die bestätigt hat. Der Dienst ist nicht auf Claude festgelegt: Eine Einstellungsseite kann ihn genauso benutzen (`source: 'admin'`).
- Eine neue Stelle ist ein Eintrag in `PLACES`: ihre Schlüssel in `settings`, ob sie das VPN betrifft, wie eine App sie holt (`fetch`) und welche (`apps`, `takes`), und was beim Speichern von Hand sonst noch geschieht (`effects`). Stellen in anderen Tabellen brauchen eigenes Lesen und Schreiben.

| Weg (nur Administrator im Browser) | Wirkung |
|---|---|
| `GET /api/v1/net-trial` | die laufende oder letzte Probe, ohne Werte |
| `POST /api/v1/net-trial/:id/keep` | „Passt so“. 403 `not_yours`, `same_computer`, `not_in_vpn`, `no_app`, `not_affected`, `not_fetched`, 409 `over`, `changed` |
| `POST /api/v1/net-trial/:id/return` | „Jetzt zurückstellen“ |
