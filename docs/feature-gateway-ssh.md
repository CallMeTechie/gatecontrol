# Fernwartung per SSH (GateControl-SSH-Schlüssel)

Technische Beschreibung. Für Anwender: [Handbuch, Kapitel 11](handbuch/11-fernwartung-ssh.md) bzw.
[guide, chapter 11](guide/11-remote-maintenance-ssh.md). Gateway-Seite:
[docs/deployment/raspberry-pi.md](https://github.com/CallMeTechie/gatecontrol-gateway/blob/main/docs/deployment/raspberry-pi.md)
(Abschnitt „Fernwartung per SSH“).

Ein SSH-Schlüssel je Server für die Wartung der eigenen Gateways. **Kernfunktion**: kein Plugin, keine Lizenz des
Plugins „Fernzugriff“. Global optional und standardmäßig aus, nur Administratoren.

Seit gc.remote Version 11 ist derselbe Schlüssel auch die Anmeldeart **„GateControl-Schlüssel“** im Plugin
„Fernzugriff“ (SSH-Geräte, Linux-Agent-Rechner), Gateways mit Fernwartung stehen dort als Geräte, und ein
Schlüsselwechsel erreicht jede Stelle, an der die Zeile steht (Abschnitt „Im Fernzugriff“ unten).

## Bausteine

| Datei | Aufgabe |
|---|---|
| `src/services/gatewaySsh/keys.js` | der Schlüssel: erzeugen, erneuern (Rotation), widerrufen; Einstellungen `gateway_ssh.enabled`, `gateway_ssh.keys` (nur öffentliche Daten) |
| `src/services/gatewaySsh/gateway.js` | Schalter je Gateway (`gateway_features.settings.ssh`), `features.ssh` im Config-Pull, Host-Key-Pin aus dem Heartbeat, Karte der Gateway-Seite, Nutzung je Gateway |
| `src/services/gatewaySsh/access.js` | der enge Kern-Zugang zu `term.js`: Admin-Prüfung, erneute Bestätigung, Kern-Ticket, Host-Key-Politik, Aktivitätslog |
| `src/services/gatewaySsh/manual.js` | Docker/Synology: Zeile einmalig per Passwort eintragen (Skript von `keySetup.js`) |
| `src/services/gatewaySsh/lines.js` | „Wo steht die Zeile“: Tabelle `core_key_lines` (Geräte, Agents, Docker/Synology), Zustände, „Wird verwendet von“ |
| `src/services/gatewaySsh/coreKey.js` | der Schlüssel im Fernzugriff: Verweis `gc:server`, `secretFor` für `term.js`, `info`, `agentKeys`, `report` |
| `src/services/gatewaySsh/forPlugin.js` | Gateways für das Plugin: `gatewaySsh.list`, `gatewaySsh.open` (Kern-Ticket mit Bestätigung auf der Seite) |
| `src/services/gatewaySsh/rotation.js` | Schlüsselwechsel über alle Zeilen: Wiederholungsjob, Abschluss automatisch oder mit Warnliste, Entfernen vor dem Widerruf |
| `src/services/gatewaySsh/hooks.js` | Hooks `gatewaySshChanged` / `coreKeyChanged` an Plugins mit `permissions.remote` |
| `src/routes/api/gatewaySsh.js` | Admin-API (nur Browser-Sitzung eines Administrators, kein API-Token) |
| `src/services/remote/sessions.js` | `createCore` / `endCore`: Tickets des Kerns (Besitzer `core:gateway-ssh`) |
| `src/services/remote/term.js` | `run()`: für Kern-Tickets Endpunkt, Schlüssel und Host-Key aus `access.connect()`; Leerlauf- und Zeitgrenze |
| `public/js/gateway-ssh*.js`, `settings-gateway-ssh.js` | Karte „Fernwartung per SSH“, Dialog „Terminal öffnen“, Assistent Schritt 2, Einstellungen |

## Der Schlüssel

- ed25519, erzeugt mit `node:crypto` (`remote/sshkeys.js generateEd25519`), Kommentar `gatecontrol:server`.
- Privater Teil im Tresor `remote_vault` (AES-256-GCM mit `GC_ENCRYPTION_KEY`) unter dem **reservierten Besitzer
  `core:gateway-ssh`**. Plugin-IDs enthalten nie `:` – `gc.remote.vault.*`, `hostKeys.*`, `sessions`, `recordings`
  eines Plugins sehen diese Zeilen nie.
- Nie angezeigt, exportiert, heruntergeladen oder geloggt. `keys.privateKeyFor()` ist die einzige Stelle, die ihn
  entschlüsselt – aufgerufen nur von `access.connect()` (Terminal) und `manual.install()` (Anmeldetest).
- Sichtbar: Typ, Fingerprint (`SHA256:…` wie `ssh-keygen -l`), öffentliche Zeile, Erzeugt am/von.
- **Schlüssel wechseln** (früher „Erneuern“): zweiter Schlüssel `next`; beide gelten bis zum Abschluss.
  - Gateways mit Fähigkeit `ssh-remote`: der Config-Pull trägt beide Zeilen, das Gateway meldet den neuen Fingerprint
    in `telemetry.features.ssh.applied`.
  - Linux-Agent mit Helfer: das Plugin reicht beide Schlüssel (`coreKey.agentKeys`) im Heartbeat weiter, der Agent
    meldet `ssh.applied` (`coreKey.report`, bis 60 s Verzug).
  - Docker/Synology (`manual_gw`), Geräte des Plugins und ältere Agents ohne Helfer: der Job `rotation.js` (alle
    5 Minuten, sofort nach dem Start; höchstens 3 gleichzeitig, 20 je Lauf) meldet sich **mit dem Schlüssel an, den die
    Zeile hat** (kein Passwort, kein TOFU: nur mit angeheftetem Host-Key), schreibt die Zeilen aller gültigen Schlüssel,
    testet den neuen und stellt bei Fehlschlag die alten Zeilen wieder her (`keySetup.updateLine`). Abgelehnt →
    `missing` (stündlich neu), nicht erreichbar → `offline` (alle 5 Minuten neu).
  - Abschluss automatisch, sobald nichts mehr offen ist (`rotation.maybeFinish`, nach jedem Heartbeat und Joblauf).
    Sonst „Jetzt abschließen …“ nur mit Warnliste: `POST /key/rotate/finish { force: true, acknowledged: [ids] }`
    (fehlt eine ID → `409 acknowledge_required` mit `open`). Pull-Gateways „kommen nach“, alle anderen sind danach
    ausgesperrt. Ein zweiter Lauf nimmt die alte Zeile überall heraus. Läuft ein Wechsel länger als 14 Tage, zeigt die
    Karte einen Hinweis. Erinnerung nach 365 Tagen.
  - Behobener Befund: Docker/Synology-Gateways zählten früher nicht mit und waren nach dem Abschluss ausgesperrt.
- **Widerrufen**: beide privaten Schlüssel sofort gelöscht, offene Sitzungen beendet – des Kerns
  (`endCore … key_revoked`) und alle Plugin-Sitzungen mit `gc:server` (`sessions.endCoreKey`); `features.ssh` entfällt,
  die Zeile geht beim nächsten Pull. Auf Wunsch vorher `removeLines: true`: Anmeldung mit dem Schlüssel und Zeile
  heraus, wo es noch geht (`rotation.removeEverywhere`). Was bleibt, steht als „Zeile noch vorhanden“ (Entfernen /
  Vergessen je Zeile).
- Backup: `remote_vault` ist im Backup (Chiffretext). Mit anderem `GC_ENCRYPTION_KEY` → `readable: false` →
  „Neu erzeugen“ ersetzt ihn; der neue öffentliche Teil geht per Pull an alle Gateways.

## Config-Pull (`features.ssh`)

```json
{ "enabled": true, "keys": ["ssh-ed25519 AAAA…BEISPIEL… gatecontrol:server"], "from": ["192.0.2.1"] }
```

Nur wenn erlaubt (Einstellungen), ein Schlüssel existiert und der Schalter dieses Gateways an ist; sonst fehlt das
Feld (kein anderer Config-Hash ändert sich). `from` ist die Hub-Adresse (`remote/targets.hubIp()`): von dort kommt
jede Verbindung des Terminals durch den Tunnel. Teil des Config-Hash (`features`).

## Gateway (Repository gatecontrol-gateway)

- `src/ssh/remoteSsh.js`: prüft `features.ssh` (nur `ssh-ed25519`, höchstens zwei, IPv4 ohne Sonderfälle) und
  schreibt `gateway-state/ssh.want` (KEY=VALUE) plus Flag `ssh-apply` (Pi) bzw. ruft das Skript direkt (Proxmox-LXC,
  nativ als root). Nach jedem Start einmal, danach nur bei Änderung.
- `rpi/rootfs/usr/local/sbin/gatecontrol-ssh` (root, über `gatecontrol-ssh.path`): liest den Wunsch nie als
  Shell-Code, prüft jeden Schlüssel mit `ssh-keygen -l` (nur ED25519/256), schreibt **nur** Zeilen mit dem Kommentar
  `gatecontrol:server` und setzt die Optionen selbst:
  `from="<Hub>",no-port-forwarding,no-agent-forwarding,no-X11-forwarding,no-user-rc`. Eigene Zeilen bleiben.
  Ohne eigenen Schlüssel `ListenAddress <VPN-Adresse>` (`02-gatecontrol-listen.conf`). Status nach
  `gateway-state/ssh-status`.
- `gatecontrol-settings` ersetzt bei `SSH_AUTHORIZED_KEY` nur die eigenen Zeilen und hebt die Listen-Beschränkung auf.
- Telemetrie `features.ssh`: `{ enabled, state: off|pending|active|error, platform: rpi|lxc, sshd, listen: vpn|all|off,
  ownKeys, applied: [SHA256:…], hostKey: { alg: 'ssh-ed25519', sha256 }, error, at }`; Fähigkeit `ssh-remote`.

## Host-Key

- Quelle `gateway`: der ed25519-Host-Key aus dem Heartbeat (authentifiziert über Token und Tunnel) wird in
  `remote_host_keys` (Besitzer `core:gateway-ssh`, Ziel `gw-<peerId>`) gepinnt. Ein neuer Key (Neuinstallation)
  ersetzt den alten nur auf diesem Weg und steht im Log (`gateway_ssh_host_key_changed`, Meldung an Admins).
- Das Terminal verbindet dann nur mit `serverHostKey: ['ssh-ed25519']` und genau diesem Fingerprint; eine Abweichung
  blockiert (`host_key_mismatch`, `gateway_ssh_denied`), kein „trotzdem verbinden“.
- Ohne Meldung (Docker/Synology, ein Gateway vor dem ersten Heartbeat): die vorhandene Bestätigung im Terminal bzw.
  der Fingerprint-Vergleich vor „Einmalig mit Passwort“ (Quelle `trust`).

## Sitzung

1. `POST /api/v1/gateways/:id/ssh/reauth` → `{ methods: { passkey, totp, password }, passkeyOptions? }`. Die
   Herausforderung liegt in der Browser-Sitzung (einmalig, 2 Minuten, an Gateway und Person gebunden).
2. `POST /api/v1/gateways/:id/ssh/session` mit `passkey` (WebAuthn-Antwort, `userVerification: required`, muss zum
   angemeldeten Konto gehören) **oder** `code` (TOTP, Wiederholschutz) **oder** – nur ohne Passkey und ohne 2FA –
   `password`. Ein Faktor zählt erst 24 Stunden nach dem Einrichten (`services/reauth.js`,
   `methods.waiting`). Fehlversuche: `gateway_ssh_denied`, nach 5 in 10 Minuten gesperrt.
3. Kern-Ticket (`sessions.createCore`): Ziel VPN-Adresse:22, Benutzer `gcadmin` (bzw. das hinterlegte Konto auf
   Docker/Synology), Aufzeichnung an, wenn das Laufwerk da ist (abwählbar). Nur Browser (`claimApp` lehnt ab).
4. Die vorhandene Terminal-Seite `/remote/session/<ref>` (xterm.js, `gc-term.v1`) mit Kopfzeile
   „SSH · <Gateway> · <Benutzer>“ und eigenen Fehlertexten; vor jedem Token prüft `access.admitTicket` erneut
   (erlaubt, Schlüssel lesbar, Schalter an, Administrator).
5. Grenzen: eine Sitzung je Gateway und Administrator, 30 Minuten ohne Eingabe (`idle`), 8 Stunden (Ende des Tickets).
6. Log: `gateway_ssh_started` (Meldung an alle Admins, Katalog „Sicherheit“ → „SSH-Sitzung auf einem Gateway“),
   `gateway_ssh_ended`, `gateway_ssh_denied`; Zeilen in `remote_sessions` mit `plugin_id = core:gateway-ssh`.

**Dateien** neben dem Terminal oder allein (`session` mit `files: true`): [feature-ssh-files.md](feature-ssh-files.md), Abschnitt „Gateways“.

## Im Fernzugriff (gc.remote Version 11)

Vertrag für Plugin und Linux-Agent: [docs/plugins.md](plugins.md) „Remote access“.

- **Einstellungen**: `gateway_ssh.remote` „Auch im Fernzugriff verwenden“ (Standard an, wirkt nur mit
  `gateway_ssh.enabled` und einem Schlüssel), `gateway_ssh.share` „Gateways im Fernzugriff freigeben“ (Standard aus).
- **Verweis statt Schlüssel**: das Plugin speichert `gc:server` als Anmeldung eines Geräts. `term.js secretOf` →
  `coreKey.secretFor`: nur wenn erlaubt, eine Zeile für genau dieses Plugin und Ziel registriert ist (das Ziel zeigt
  noch dorthin, wo es bei der Registrierung zeigte) und der Host-Key gepinnt ist. Erst dann wird der private Schlüssel
  (`keys.privateKeyStrict`: nur ein Schlüssel, den die Zeile hat) für die Verbindung entschlüsselt. Nie für guacd,
  nie in Antworten, Logs, Tickets oder Exporten.
- **Kein Gateway**: die VPN-Adressen der Gateways und der Hub selbst sind nie Ziel (`ERR_REMOTE_CORE_KEY_GATEWAY`) –
  sonst käme ein Plugin an den Kernregeln vorbei.
- **Registrieren**: `installKey { coreKey: true, actorId }` (einmal Passwort, Host-Key zuerst, beide Zeilen während
  eines Wechsels, Test), `coreKey.lineFor` + `testKey { credential: 'gc:server' }` (Kopierweg), `coreKey.adopt`
  (Gerätschlüssel → GateControl-Schlüssel, Anmeldung mit dem alten Schlüssel, gleicher Kommentar), `coreKey.report`
  (Agent). Wählen darf nur ein Administrator in einer laufenden Anfrage. Zeilen haben `no-user-rc`.
- **`core_key_lines`** (Migration 175): `plugin_id`, `target_id`, `kind` (`target` | `agent` | `manual_gw`), `account`,
  `comment` (`gatecontrol:<id>`, `gatecontrol-agent:<deviceId>`, `gatecontrol:server`), `target_json`, `from_json`,
  `applied_json` (Fingerprints in der Zeile), `state` (`ok` | `pending` | `offline` | `missing` | `error` |
  `line_present`), `helper`, Zeiten. Im Backup (ohne Schlüssel). `keyScript` akzeptiert auch `gatecontrol-agent:`.
- **Gateways im Plugin**: `gatewaySsh.list()` (nur eingeschaltete, keine Adresse), `gatewaySsh.open({ peerId, user })` →
  Kern-Ticket mit `reauth: 'page'`: die Terminal-Seite zeigt vor dem ersten Token den Bestätigungsdialog
  (`POST /remote/session/<ref>/reauth`, `/confirm` – Passkey, sonst 2FA, sonst Passwort; dieselbe Sperre nach 5
  Fehlversuchen), `mint` antwortet vorher `409 reauth_required`. Danach gelten Pin, eine Sitzung je Gateway und Person
  (über beide Oberflächen), Leerlauf, 8 h, Aufzeichnung (im Dialog abwählbar) und Log; `gateway_ssh_started`/`_denied`
  tragen `via: <plugin>` und `source: 'remote'`. Nicht-Admins nur mit `share` (sonst `forbidden`); beim Ausschalten
  enden deren Sitzungen. Nur Browser.
- **Hooks**: `gatewaySshChanged` (an/aus, umbenannt, gelöscht, deaktiviert, Fernwartung verboten, Schlüssel
  erzeugt/gewechselt/widerrufen, Freigabe geändert) und `coreKeyChanged` (Phasen des Schlüssels).
- **Gateway gelöscht** (`peers.remove`/`batch`): Sitzungen enden, der Pin `gw-<id>` wird gelöscht (behobener Befund),
  eine registrierte Docker/Synology-Zeile steht als „Zeile noch vorhanden“.

## Admin-API

| Methode | Pfad | |
|---|---|---|
| GET/PUT | `/api/v1/gateway-ssh` | Karte mit `usage` (Gateways, Agents, Geräte – Name, Art, Zustand) und `pending`; `{ enabled?, remote?, share?, files? }` |
| POST | `/api/v1/gateway-ssh/key` | erzeugen (auch „Neu erzeugen“ bei unlesbarem Schlüssel) |
| POST | `/api/v1/gateway-ssh/key/rotate`, `/key/rotate/finish` `{ force, acknowledged }`, `/key/revoke` `{ removeLines }` | wechseln, abschließen, widerrufen |
| POST | `/api/v1/gateway-ssh/key/lines/retry`, `/key/lines/:id/retry`, `/:id/remove`, `/:id/forget` | offene erneut versuchen, eine Zeile erneut / entfernen / vergessen |
| GET/PUT | `/api/v1/gateways/:id/ssh` | Karte des Gateways; `{ enabled, user }` |
| POST | `/api/v1/gateways/:id/ssh/reauth`, `/session` | Bestätigung, Ticket |
| POST | `/api/v1/gateways/:id/ssh/scan`, `/install` | Docker/Synology: Host-Key, Zeile einmalig per Passwort |
| POST | `/api/v1/gateways/:id/ssh/recordings/:rid/play` | Aufzeichnung abspielen |

Alle nur mit Browser-Sitzung eines Administrators (`requireAdminSession`), CSRF; API-Tokens werden abgewiesen. Keine
Antwort enthält den privaten Schlüssel oder eine Adresse (außer der kopierbaren Zeile mit `from=` auf
Docker/Synology).

## Plattformen

| Plattform | Weg |
|---|---|
| Raspberry Pi (Image) | Fähigkeit `ssh-remote` (hardware.json `ssh_start`), Path-Unit + Root-Skript |
| Proxmox (LXC, nativ) | derselbe Skript-Aufruf direkt aus dem Dienst; nur der LXC; lief sshd schon, bleibt seine globale Konfiguration |
| Docker / Synology | keine Fähigkeit; „Schlüsselzeile kopieren“ oder „Einmalig mit Passwort einrichten“ (`manual.js`) |

Ohne Fähigkeit steht ein Pi oder Proxmox-LXC auf `mode: 'update'`; `view().update.reason` sagt, was hilft
(`gateway.js` `updateReason`, ab `MIN_VERSION` 1.60.0):

- `gateway` – die Gateway-Version ist älter: das nächste Gateway-Update bringt die Funktion („Update nötig“).
- `image` – ein Pi, dessen Image älter ist (oder ein aktuelles Gateway ohne die Fähigkeit): Path-Unit und Skript
  gehören zum Pi-Image, das Auto-Update erneuert nur die Container. Nur ein neu geflashtes Image hilft
  („Neues Pi-Image nötig“, Handbuch 6.5); Einschalten antwortet `409 image_outdated`.

## Tests

- Server: `tests/gateway_ssh_remote.test.js` (Version 11: `gc:server` nur registriert + gepinnt, nie ein Gateway, nie
  der Schlüssel in Antworten/Log, installKey/lineFor/testKey/adopt, Wechsel per Anmeldung mit altem Schlüssel,
  Abschluss nur mit Warnliste, Widerruf beendet Plugin-Sitzungen, Gateway-Ticket mit Bestätigung auf der Seite und
  einer Sitzung je Gateway, Agent-Meldung, Pin beim Löschen weg, Hooks), `tests/gateway_ssh.test.js` (Schlüssel, Nichtherausgabe in API/Log/Aktivität, nur Admins, Re-Auth,
  Config-Pull, Host-Key-Pin, Terminal gegen einen ssh2-Server, Leerlauf, Rotation, Widerruf, Docker/Synology),
  `tests/gateway_ssh_kit.test.js` (Karten-Logik, Seiten, Texte), `tests/gateway_ssh_update_reason.test.js` (Update oder
  neues Pi-Image), Browser-Szenario `gatewayssh`.
- Gateway: `tests/ssh_remote.test.js`, `rpi/tests/test-gatecontrol-ssh.sh`, `tests/live/ssh-live.sh` (echter sshd
  im Netz-Namensraum: Anmeldung nur vom Hub, sshd nur auf der VPN-Adresse, keine Weiterleitung).
