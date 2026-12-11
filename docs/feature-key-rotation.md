# Schlüssel erneuern

Ein Peer oder ein Gateway bekommt ein **neues WireGuard-Schlüsselpaar und einen neuen
PresharedKey** — immer beides, es gibt keine Option „nur PSK“. Nur Admins, nur in einer
Anmeldung im Browser: ein API-Token bekommt `403 { error: "session_required" }` (wie
`setup-bundle`), jede andere Anmeldung hält schon `requireAdmin` der Admin-API fern.
Keine Selbstbedienung im Portal.

Code: `src/services/peers.js` (`rotateKeys`, `batchRotateKeys`, `keyState`),
`src/services/gateways.js` (`startRekey`, `completeRekey`, `rekeyState`, `expireRekeys`,
`activatePairingKeys`), `src/services/presharedKeys.js` (`kindOf`, `kindsOf`),
Oberfläche `public/js/peers.js`, `public/js/gateway-manage.js`, `public/js/gateways.js`.

## Peer-Arten

`presharedKeys.kindOf(peer)` — dieselbe Einteilung wie beim Nachtragen fehlender PSKs:

| Art | Erkennung | Erneuern |
|-----|-----------|----------|
| `app` | regulärer Peer mit gebundener App (`api_tokens.peer_id`, Scope `client`, nicht abgelaufen) | sofort umgestellt; `config_changed` an die App, die die neue Konfiguration selbst lädt |
| `manual` | keine App gebunden (heruntergeladene `.conf` / QR) | nur mit `confirm_manual: true` (Pflicht-Häkchen); danach QR, Kopieren, Download |
| `gateway` | `peer_type = 'gateway'` | eigener Weg (unten), nie über die Peer-Endpunkte |

## Gemeinsamer Ablauf (Peer)

1. Neues Schlüsselpaar + PSK erzeugen (schlägt das fehl: `keygen_failed`, nichts geändert).
2. Traffic der alten Schlüssel bis jetzt festhalten (`traffic.takeSnapshot`).
3. In **einer** Transaktion: `public_key`, `private_key_encrypted`, `preshared_key_encrypted`,
   `keys_rotated_at = datetime('now')`, `keys_fetched_at = NULL`.
4. `config_changed` (vor dem Umschreiben, das Gerät hört es noch durch den Tunnel).
5. `rewriteWgConfig({ strict: true })` — kann wg0.conf nicht geschrieben werden oder schlägt
   `wg syncconf` fehl, bekommen alle Zeilen ihre alten Schlüssel zurück (`wg_write_failed`).
6. Alten Public Key ausdrücklich mit `wireguard.removePeer(alt)` entfernen (`syncconf`
   entfernt keine Peers).
7. Protokoll: `peer_keys_rotated` bzw. `batch_peers_keys_rotated`, Schwere `warning`, nur die
   ersten 8 Zeichen des Public Keys.

`GET /api/v1/client/config` setzt nach einer Erneuerung einmal `keys_fetched_at` (Schritt
„App hat die neue Konfiguration geladen“).

## Admin-API

| Methode | Pfad | Body | Antwort |
|---------|------|------|---------|
| POST | `/api/v1/peers/:id/rotate-keys` | `{ confirm_manual?: true }` | `200 { ok, peer: { id, name, kind, public_key, keys_rotated_at } }`; `400 confirm_required`, `404`, `409 gateway`, `500 keygen_failed \| wg_write_failed` (je `{ ok:false, code, error }`) |
| POST | `/api/v1/peers/batch` | `{ action: "rotate-keys", ids: [..] }` | `200 { ok, affected, rotated:[{id,name}], skipped:[{id,name,reason:"manual"\|"gateway"}], failed:[{id,name,reason:"keygen_failed"\|"wg_write_failed"}] }` |
| GET | `/api/v1/peers/:id/keys` | — | `{ ok, keys: { peer_id, name, kind, enabled, public_key, has_preshared_key, keys_created_at, keys_rotated_at, keys_fetched_at, online, handshake_at, handshake_after_rotation } }` |
| GET | `/api/v1/gateways/:id/rekey` | — | `{ ok, rekey: { can_auto, reason, mode, state, requested_at, expires_at, done_at, expired_at, heartbeat_after_done, has_preshared_key, keys_created_at, keys_rotated_at } }` |
| POST | `/api/v1/gateways/:id/rotate-keys` | `{ mode: "auto" \| "pairing", setup_code?: false }` | `auto`: `200 { ok, rekey }`, `409 rekey_unsupported`; `pairing`: `200 { ok, rekey, code, server, expiresAt }` (ohne Code bei `setup_code: false`) |

`GET /api/v1/peers` liefert je Peer zusätzlich `key_kind`, `has_preshared_key`,
`keys_rotated_at`, `keys_fetched_at`; `GET /api/v1/gateways` je Gateway `has_preshared_key`,
`keys_created_at`, `keys_rotated_at`.

`state`: `none` · `pending` (wartet auf das Gateway) · `pairing` (wartet auf den Code) ·
`done` (abgeholt) · `expired` (15 min verstrichen, alter Schlüssel gilt).

## Gateway: automatischer Weg

Nur angeboten, wenn der letzte Heartbeat es meldet (sonst nur der Rückfallweg):

```
telemetry.capabilities  enthält "rekey"
telemetry.config_writable === true      (Ordner config beschreibbar, gateway.env lässt sich ersetzen)
```

1. `POST /api/v1/gateways/:id/rotate-keys { mode: "auto" }` legt neue Schlüssel in
   `gateway_meta.rekey_*` bereit (Modus `auto`, `rekey_requested_at`). Der Tunnel läuft mit
   dem alten Schlüssel weiter. Push `POST /api/config-changed` an das Gateway.
2. Solange Schlüssel warten, enthalten die Antworten an **dieses** Gateway `rekey: true`:
   - `GET /api/v1/gateway/config` → `{ …config, config_hash, rekey: true }` (nicht im Hash)
   - `GET /api/v1/gateway/config/check?hash=…` → `200 { config_hash, rekey: true }`, auch bei
     gleichem Hash (sonst `304`)
   - `POST /api/v1/gateway/heartbeat` → `200 { ok: true, rekey: true }`
   Ohne wartende Schlüssel fehlt das Feld (Antworten wie bisher).
3. Das Gateway holt sie ab — **API-Vertrag**:

```
POST /api/v1/gateway/rekey
Authorization: Bearer <GC_API_TOKEN>          (das bisherige Gateway-Token)
Content-Type: application/json                (Body leer oder {})

200 { "ok": true, "envContent": "<vollständige gateway.env>" }
    Format wie POST /api/v1/gateway/pair: GC_SERVER_URL, GC_API_TOKEN (NEU), GC_GATEWAY_TOKEN (NEU),
    GC_TUNNEL_IP, GC_PROXY_PORT, GC_API_PORT, GC_HEARTBEAT_INTERVAL_S, GC_POLL_INTERVAL_S,
    WG_PRIVATE_KEY (NEU), WG_PUBLIC_KEY (NEU), WG_PRESHARED_KEY (NEU), WG_ENDPOINT,
    WG_SERVER_PUBLIC_KEY, WG_ADDRESS, WG_ALLOWED_IPS, WG_DNS
409 { "ok": false, "error": "no_rekey_pending" }   nichts wartet (oder 15 min verstrichen)
500 { "ok": false, "error": "wg_write_failed" }    nichts geändert, Schlüssel warten weiter, altes Token gilt
500 { "ok": false, "error": "rekey_failed" }       unerwarteter Fehler
401/403 wie jede Gateway-Anfrage (missing_bearer_token, invalid_token, gateway_disabled)
Cache-Control: no-store
```

   Mit `200` ist der Server **sofort** umgestellt: neue Schlüssel aktiv, wg0.conf geschrieben,
   alter Public Key aus dem Interface entfernt, **beide Tokens erneuert** — das Token dieser
   Anfrage gilt danach nicht mehr. Das Gateway ersetzt seine `gateway.env` durch `envContent`
   (atomar), startet WireGuard/sich neu und meldet sich mit dem neuen Token (Heartbeat). Geht
   die Antwort verloren, bekommt das Gateway mit dem alten Token `403 invalid_token` und fragt
   auf seiner Einrichtungsseite nach einem Code (Rückfallweg).
4. Nicht innerhalb von **15 Minuten** abgeholt (`GC_REKEY_TIMEOUT_MS`): die wartenden Schlüssel
   werden verworfen (minütlicher Lauf und bei jeder Anfrage des Gateways), der alte Schlüssel
   bleibt gültig, Protokoll `gateway_keys_rotation_expired` (Schwere `warning`); der Dialog
   bietet „Mit Einrichtungscode weiter“.

Protokoll: `gateway_keys_rotation_requested` (info), `gateway_keys_rotated` (warning, mit
`via: auto | pairing`, nur Präfix des Public Keys).

## Gateway: Rückfallweg „Neu koppeln mit neuen Schlüsseln“

`POST /api/v1/gateways/:id/rotate-keys { mode: "pairing" }` = `renewAccess` (Zugang endet
sofort, Einrichtungscode) mit wartenden Schlüsseln im Modus `pairing`. Sie werden erst aktiv,
wenn der Code eingelöst wird (`redeemPairingCode`): die neue `gateway.env` aus `/pair` enthält
sie, wg0.conf folgt sofort danach. Ein Gateway ohne Einrichtungsseite (`setup_code: false`)
geht den Dateiweg: die nächste neue `gateway.env` (`POST /api/v1/peers/:id/gateway-env/rotate`,
NAS-Paket) aktiviert die Schlüssel. Ein einfaches „Zugang erneuern“ verwirft wartende Schlüssel.
Wartende Schlüssel kommen nie in ein Backup.

## Abzeichen „ohne PSK“ (Gateway)

Ein Gateway ohne PresharedKey (`GET /api/v1/gateways` → `has_preshared_key: false`) zeigt im
Kopf das Abzeichen „ohne PSK“. Es ist ein Knopf (`gateways.js` `noPskChip`, `data-act="psk-add"`):
ein Klick öffnet direkt „Schlüssel erneuern“ (`GCGatewayManage.run('gm-rekey', …)`), ohne den
Umweg über Mehr › Verwalten. Neben „PresharedKey: fehlt“ unter „Gerät & Software“ steht derselbe
Weg als „PresharedKey nachrüsten …“. Es gibt **keinen** eigenen Endpunkt „nur PSK“: der
automatische Weg oben ist bereits der sichere Übergang — der Server stellt erst um, wenn das
Gateway die neuen Schlüssel mit seinem alten Token abgeholt hat; holt es sie nicht binnen
15 Minuten ab, bleibt der alte Schlüssel gültig. Schlüssel und PSK stehen nie in der Oberfläche,
in Protokollen oder Mitteilungen (nur der Präfix des Public Keys).

Kann das Gateway den automatischen Weg nicht (`reason`), sagt der Rückfall-Dialog warum:
`no_capability` → `gwm.rekey_hint_no_capability` („Gateway zuerst aktualisieren“),
`config_readonly` → `gwm.rekey_hint_config_readonly`.

Woher Gateways ohne PSK kommen: `presharedKeys.backfill` füllt beim Start nur Peers mit App;
Gateways lässt es aus (ein PSK nur auf der Serverseite würde den Tunnel trennen) und meldet sie
als Warnung. Das betrifft jedes Gateway einzeln, auch Pool-Mitglieder (nacheinander erneuern;
den kurzen Neustart deckt der Pool ab, wenn er länger als die Schwelle dauert). Client-Peers ohne
App (heruntergeladene `.conf`) behalten ihren Hinweis in der Peer-Liste und bekommen den PSK
über „Schlüssel erneuern“ mit neuer Konfiguration.

## Traffic

`services/traffic.js` zählt je Public Key. Nach der Umstellung ist der alte Schlüssel aus dem
Interface verschwunden, der neue beginnt bei 0. Deshalb:

- Ein Schlüssel, der seit dem letzten Schnappschuss neu im Interface ist, zählt mit seinen
  ganzen Zählern (WireGuard beginnt bei 0) — einmal, nicht doppelt.
- Ein verschwundener Schlüssel zieht nichts ab; die Summe des Schnappschusses ist die Summe
  der Deltas je Schlüssel (vorher die Differenz der Gesamtzähler, die beim Verschwinden des
  alten Schlüssels den neuen Verkehr verschluckte).
- Zähler, die fallen (Neustart des Interfaces): 0, nie negativ.
- Antwortet `wg` nicht (`running: false`), bleibt die Basis stehen — sonst zählte der nächste
  Schnappschuss alles noch einmal.
- Vor dem Umstellen wird ein Schnappschuss genommen (die letzten Bytes des alten Schlüssels).

## Oberfläche

Peer-Liste: Hinweis-Chip „N ohne PresharedKey“ (`#hints=nopsk`), „Schlüssel erneuern …“ im
„⋯“-Menü (bei Geräten ohne App mit dem Hinweis „Neue Konfiguration muss neu verteilt werden“),
„Schlüssel erneuern …“ in der Leiste der Mehrfachauswahl, Abschnitt „WireGuard-Schlüssel“ im
Bearbeiten-Dialog. Gateways: Mehr › Verwalten › „Schlüssel erneuern …“ vor „Zugang erneuern …“,
Kopf-Chip „ohne PSK“, Zeilen „PresharedKey“ und „Schlüssel erzeugt“ unter „Gerät & Software“.
In der Ansicht der neuen Konfiguration sind Schlüssel und Serveradresse ausgeblendet
(Kopieren und Download enthalten die ganze Datei).
