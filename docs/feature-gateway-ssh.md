# Fernwartung per SSH (GateControl-SSH-Schlüssel)

Technische Beschreibung. Für Anwender: [Handbuch, Kapitel 11](handbuch/11-fernwartung-ssh.md) bzw.
[guide, chapter 11](guide/11-remote-maintenance-ssh.md). Gateway-Seite:
[docs/deployment/raspberry-pi.md](https://github.com/CallMeTechie/gatecontrol-gateway/blob/main/docs/deployment/raspberry-pi.md)
(Abschnitt „Fernwartung per SSH“).

Ein SSH-Schlüssel je Server für die Wartung der eigenen Gateways. **Kernfunktion**: kein Plugin, keine Lizenz des
Plugins „Fernzugriff“. Global optional und standardmäßig aus, nur Administratoren.

## Bausteine

| Datei | Aufgabe |
|---|---|
| `src/services/gatewaySsh/keys.js` | der Schlüssel: erzeugen, erneuern (Rotation), widerrufen; Einstellungen `gateway_ssh.enabled`, `gateway_ssh.keys` (nur öffentliche Daten) |
| `src/services/gatewaySsh/gateway.js` | Schalter je Gateway (`gateway_features.settings.ssh`), `features.ssh` im Config-Pull, Host-Key-Pin aus dem Heartbeat, Karte der Gateway-Seite, Nutzung je Gateway |
| `src/services/gatewaySsh/access.js` | der enge Kern-Zugang zu `term.js`: Admin-Prüfung, erneute Bestätigung, Kern-Ticket, Host-Key-Politik, Aktivitätslog |
| `src/services/gatewaySsh/manual.js` | Docker/Synology: Zeile einmalig per Passwort eintragen (Skript von `keySetup.js`) |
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
- **Erneuern**: zweiter Schlüssel `next`; der Config-Pull trägt beide Zeilen. Sobald jedes eingeschaltete Gateway mit
  Fähigkeit `ssh-remote` den neuen Fingerprint in `telemetry.features.ssh.applied` meldet, wird `next` zu `current`
  und der alte private Schlüssel gelöscht (`gateway.maybeFinishRotation`, bei jedem Heartbeat). „Jetzt abschließen“
  erzwingt es. Erinnerung nach 365 Tagen.
- **Widerrufen**: beide privaten Schlüssel sofort gelöscht, offene Sitzungen beendet (`endCore … key_revoked`),
  `features.ssh` entfällt, die Zeile geht beim nächsten Pull. Gateways, die noch `applied` melden, stehen als
  „Zeile noch vorhanden“.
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
   `password`. Fehlversuche: `gateway_ssh_denied`, nach 5 in 10 Minuten gesperrt.
3. Kern-Ticket (`sessions.createCore`): Ziel VPN-Adresse:22, Benutzer `gcadmin` (bzw. das hinterlegte Konto auf
   Docker/Synology), Aufzeichnung an, wenn das Laufwerk da ist (abwählbar). Nur Browser (`claimApp` lehnt ab).
4. Die vorhandene Terminal-Seite `/remote/session/<ref>` (xterm.js, `gc-term.v1`) mit Kopfzeile
   „SSH · <Gateway> · <Benutzer>“ und eigenen Fehlertexten; vor jedem Token prüft `access.admitTicket` erneut
   (erlaubt, Schlüssel lesbar, Schalter an, Administrator).
5. Grenzen: eine Sitzung je Gateway und Administrator, 30 Minuten ohne Eingabe (`idle`), 8 Stunden (Ende des Tickets).
6. Log: `gateway_ssh_started` (Meldung an alle Admins, Katalog „Sicherheit“ → „SSH-Sitzung auf einem Gateway“),
   `gateway_ssh_ended`, `gateway_ssh_denied`; Zeilen in `remote_sessions` mit `plugin_id = core:gateway-ssh`.

## Admin-API

| Methode | Pfad | |
|---|---|---|
| GET/PUT | `/api/v1/gateway-ssh` | Karte; `{ enabled }` |
| POST | `/api/v1/gateway-ssh/key` | erzeugen (auch „Neu erzeugen“ bei unlesbarem Schlüssel) |
| POST | `/api/v1/gateway-ssh/key/rotate`, `/key/rotate/finish`, `/key/revoke` | erneuern, abschließen, widerrufen |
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

- Server: `tests/gateway_ssh.test.js` (Schlüssel, Nichtherausgabe in API/Log/Aktivität, nur Admins, Re-Auth,
  Config-Pull, Host-Key-Pin, Terminal gegen einen ssh2-Server, Leerlauf, Rotation, Widerruf, Docker/Synology),
  `tests/gateway_ssh_kit.test.js` (Karten-Logik, Seiten, Texte), `tests/gateway_ssh_update_reason.test.js` (Update oder
  neues Pi-Image), Browser-Szenario `gatewayssh`.
- Gateway: `tests/ssh_remote.test.js`, `rpi/tests/test-gatecontrol-ssh.sh`, `tests/live/ssh-live.sh` (echter sshd
  im Netz-Namensraum: Anmeldung nur vom Hub, sshd nur auf der VPN-Adresse, keine Weiterleitung).
