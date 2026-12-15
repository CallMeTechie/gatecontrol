# CON10ER-Integration: Schnittstellenvertrag

Status: Entwurf V0 (15.12.2026), verbindlich für GateControl-Server, gatecontrol-gateway (Container-Profil) und CON10ER 0.3.0. Wer davon abweicht, ändert zuerst dieses Dokument, in allen drei Repositories gleich (Kopie in CON10ER: `docs/gatecontrol-vertrag.md`).

Hintergrund: CON10ER (selbst gehostete Container-Verwaltung) nutzt GateControl optional als öffentlichen Eingang. Pro CON10ER-Host läuft ein schlankes Container-Gateway aus der Codebasis des Home-Gateways (`GC_PROFILE=container`). CON10ER verwaltet seine Routen deklarativ über eine eigene API mit eigenem Token-Scope.

## 1. Entscheidungen

| # | Entscheidung |
|---|---|
| E1 | **Keine eigene Lizenzfunktion.** Es gelten die vorhandenen Lizenzwerte (`api_tokens`, `http_routes`, `l4_routes`, `gateway_peers`, `gateway_http_targets`, `gateway_tcp_routing`, `route_auth`, …). Container-Gateways zählen als `gateway_peers`. Ohne `api_tokens` kann kein Integrations-Token angelegt werden. |
| E2 | Eine CON10ER-Installation verbindet sich mit **genau einem** GateControl-Server. Ein GateControl-Server kann **mehrere** CON10ER-Installationen bedienen. Getrennt wird über die Installations-ID. |
| E3 | Zertifikate: Caddy-ACME **pro Hostname** (HTTP-01/TLS-ALPN) wie bei jeder Route. Keine Wildcards, kein DNS-01 für Routen in diesem Schritt. |
| E4 | Pfad-Routen werden geliefert (Abschnitt 5.3). |
| E5 | Eigentum: Domain, Ziel, Typ, Ports, Ein/Aus und `external_enabled` gehören CON10ER und sind in GateControl gesperrt. Schutz (Route-Login, WAF, IP/Geo-Filter über die Oberfläche, Rate-Limit, Bot-Blocker, mTLS, Header) gehört GateControl; CON10ER liest ihn nur und verlinkt. |
| E6 | Ein Hostname oder L4-Port, den es in GateControl bereits (manuell oder durch eine andere Installation) gibt, wird **nicht** übernommen. Die Antwort meldet einen Konflikt. |
| E7 | Kopplung automatisch über das Integrations-Token, kein manueller Code in CON10ER. |
| E8 | Die Gateway-Version bestimmt CON10ER (Image per Digest gepinnt). GateControl stößt bei Container-Gateways kein Self-Update an; `selfUpdate` antwortet „managed“. |
| E9 | Basic Auth mit mehreren Benutzern entfällt. CON10ER kennt nur den Schalter „Routen-Login“, der in GateControl `route_auth` aktiviert; die Anmeldemethode stellt man in GateControl ein. |

## 2. Begriffe

| Begriff | Bedeutung |
|---|---|
| Installation | Eine CON10ER-Instanz, ID `installation_id` (UUID, von CON10ER erzeugt, stabil). |
| Integrations-Token | `gc_…`-Token mit Scope `integration`, angelegt von einer Admin-Sitzung in GateControl. Bindet sich beim ersten `POST /register` an genau eine Installation. |
| Container-Gateway | Gateway-Peer mit `gateway_meta.kind='container'`, `managed_by=<installation_id>`, `external_ref=<CON10ER-Environment-ID>`. |
| Modus / `transport` | `tunnel` (WireGuard, ausgehend vom Gateway), `direct` (GateControl → mTLS auf einen Port des Hosts), `local` (GateControl und Gateway auf derselben Maschine, Netz `con10er-gc`). |
| Verwaltete Route | Route mit `managed_by=<installation_id>` und `external_ref=<CON10ER-Routen-ID>`. |

## 3. Versionen

- `api_level`: **1**. CON10ER verlangt `api_level >= 1` und lehnt höhere Hauptlevel nicht ab, solange `api_level_min <= 1`.
- GateControl liefert in `GET info` beides: `api_level` (aktuell) und `api_level_min` (ältester noch unterstützter).
- Container-Gateway: Image `ghcr.io/callmetechie/gatecontrol-gateway-container:<version>`; Mindestversion für api_level 1: die erste Version mit Container-Profil (wird beim Release eingetragen).

## 4. Integrations-API (GateControl)

Basis: `<server_url>/api/v1/integrations/con10er`. Authentifizierung: `Authorization: Bearer gc_…` mit Scope `integration` (oder `full-access`, dann **ohne** Bindung; nur für Tests). Jede Anfrage außer `register` und `info` trägt `X-Con10er-Installation: <installation_id>`; passt sie nicht zur Bindung des Tokens → 403 `installation_mismatch`.

Fehlerformat überall: `{"ok":false,"error":{"code":"<code>","message":"<Text>","field":"<optional>"}}`, Erfolg `{"ok":true, …}`.

| Code | HTTP | Bedeutung |
|---|---|---|
| `unauthorized` | 401 | Token fehlt/ungültig |
| `forbidden_scope` | 403 | Scope reicht nicht |
| `installation_mismatch` | 403 | Token gehört zu anderer Installation |
| `license_limit` | 402 | Lizenzwert erreicht/fehlt; `field` nennt den Lizenzschlüssel |
| `conflict_domain` | 409 | Hostname gehört manuell oder fremd |
| `conflict_port` | 409 | L4-Port belegt |
| `locked_field` | 409 | (nur GateControl-Oberfläche/API) Feld gehört CON10ER |
| `invalid` | 400 | Validierung; `field` gesetzt |
| `not_found` | 404 | |
| `gateway_offline` | 503 | Gateway nicht erreichbar (nur bei synchronen Aufrufen) |

### 4.1 `POST /register`
Body `{"installation_id":"<uuid>","name":"con10er.example.de","con10er_version":"0.3.0"}`. Bindet das Token (idempotent für dieselbe ID; andere ID → 403 `installation_mismatch`). Antwort `{"ok":true,"installation_id":"…"}`.

### 4.2 `GET /info`
```json
{"ok":true,
 "gatecontrol_version":"1.350.0","api_level":1,"api_level_min":1,
 "server_url":"https://gc.example.de",
 "public_ipv4":"203.0.113.5","public_ipv6":"2001:db8:5::5",
 "wireguard_port":51820,
 "installation_id":"…|null",
 "license":{"plan":"pro","api_tokens":true,"http_routes":{"used":12,"limit":100},
   "l4_routes":{"used":2,"limit":20},"gateway_peers":{"used":5,"limit":10},
   "gateway_tcp_routing":true,"route_auth":true,"waf":true},
 "capabilities":["transport-tunnel","transport-direct","transport-local","path-routes"],
 "acme":{"email":"admin@example.de","staging":false},
 "ui_url":"https://gc.example.de"}
```
`limit: -1` = unbegrenzt.

### 4.3 Gateways
- `GET /gateways` → `{"ok":true,"gateways":[Gateway…]}` (nur eigene Installation).
- `POST /gateways` Body `{"external_ref":"env-12","name":"srv-hetzner-01","transport":"direct","endpoint":{"host":"198.51.100.44","port":8443}}` (`endpoint` nur bei `direct`, Pflicht). Antwort `{"ok":true,"gateway":Gateway,"pairing":{"code":"…","expires_at":"ISO"}}`. Gibt es für `external_ref` schon ein Gateway → 200 mit dem bestehenden und einem **neuen** Kopplungscode.
- `PATCH /gateways/:id` Body `{"transport":…, "endpoint":…, "name":…}` → Gateway. Wechsel des Transports invalidiert WireGuard-Peer bzw. Zertifikat; das Gateway erhält die Änderung per Config-Pull und schreibt sich neu ein (Abschnitt 6.3).
- `DELETE /gateways/:id` → löscht Gateway **und** alle verwalteten Routen, die es als Ziel haben.

`Gateway`:
```json
{"id":17,"external_ref":"env-12","name":"srv-hetzner-01","transport":"direct",
 "endpoint":{"host":"198.51.100.44","port":8443},
 "paired":true,"alive":true,"last_seen":"ISO","version":"1.60.0",
 "capabilities":["profile-container","docker-dns","transport-direct","path-routes"],
 "networks":["shop-prod_default","con10er-gc"],"local_address":null,
 "tunnel_ip":"10.8.0.17|null","route_count":4,"config_hash":"…"}
```

**Kopplung**: CON10ER löst den Code selbst über den vorhandenen öffentlichen Endpunkt ein: `POST /api/v1/gateway/pair` mit `{"code":"…","profile":"container"}`. Die Antwort ist die `gateway.env` (wie heute, plus `GC_PROFILE=container`, `GC_TRANSPORT=<transport>`, `GC_DIRECT_PORT=<port>` bei direct). Bei `tunnel` enthält sie wie heute WireGuard-Schlüssel und Tunnel-IP; bei `direct`/`local` **keine** WireGuard-Werte. CON10ER legt die Datei verschlüsselt ab und schreibt sie per Docker-Archive-API nach `/config/gateway.env` ins Volume des Gateways (nie als Umgebungsvariable).

### 4.4 Routen (deklarativ)
`PUT /routes` Body:
```json
{"routes":[RouteSpec…]}
```
Ersetzt die **gesamte** Menge der verwalteten Routen dieser Installation: fehlende anlegen, abweichende ändern, nicht mehr genannte löschen. Alles in **einem** Caddy-Abgleich mit Rollback. Routen mit Konflikt werden ausgelassen, die anderen trotzdem angewendet (kein Alles-oder-nichts). Antwort:
```json
{"ok":true,"config_hash":"…","results":[
 {"external_ref":"r-41","id":301,"status":"applied|unchanged|conflict|error",
  "error":{"code":"conflict_domain","message":"…"}|null,
  "tls":{"status":"pending|valid|error|paused|none","not_after":"ISO|null"},
  "ui_url":"https://gc.example.de/routes/301"}]}
```
`GET /routes` → `{"ok":true,"routes":[RouteState…]}`: RouteSpec plus `id`, `tls`, `ui_url` und nur lesbar `protection: {"route_auth":"password|email|totp|null","waf":bool,"ip_filter":bool,"rate_limit":bool,"bot_blocker":bool}`.

`RouteSpec`:
```json
{"external_ref":"r-41","domain":"shop.example.de","type":"http","gateway_id":17,"enabled":true,
 "http":{"target":{"host":"shop-prod-web-1","port":8080},
   "paths":[{"prefix":"/api","target":{"host":"shop-prod-api-1","port":3000},"strip_prefix":false}],
   "backend_https":false,"https_redirect":true,"hsts":true,"max_body_mb":0,
   "route_login":false,"ip_allow":["198.51.100.0/24"]},
 "l4":null}
```
L4: `"type":"l4","http":null,"l4":{"protocol":"tcp","listen_port":2222,"target":{"host":"git-ssh-1","port":22}}`. `udp` nur bei `transport=tunnel`, sonst `invalid`.

Abbildung in GateControl: `domain`; `route_type`; `target_kind='gateway'`, `target_peer_id=gateway_id`, `target_lan_host/port=target`; `external_enabled=1` immer; `https_enabled=https_redirect`; `hsts_enabled`; `max_body_mb`; `backend_https`; `route_auth_enabled=route_login` (Methode in GateControl, Standard Passwort); `ip_filter` Whitelist aus `ip_allow` (leer = aus); `l4_listen_port`; neue Spalte `paths` (JSON). Verwaltete Routen werden **keiner Domain-Zone automatisch zugeordnet** (`hosts.assignRoute`/`domainZones.applyGateway` überspringen `managed_by IS NOT NULL`).

Validierung: `domain` gültiger FQDN, eindeutig über alle Routen; `paths[].prefix` beginnt mit `/`, ohne `..`, max. 32 Einträge, eindeutig; `target.host` `[a-zA-Z0-9._-]{1,253}`, `port` 1–65535; `listen_port` 1–65535 und nicht in der Sperrliste (22, 80, 443, 51820, Admin-Ports von GateControl).

Domain-Prüfung (`routeDomainPolicy`): Für verwaltete Routen gilt statt der Basisdomain-Prüfung: Der **Hostname selbst** (A/AAAA) zeigt auf `public_ipv4`/`public_ipv6` **oder** es gibt einen TXT `_gatecontrol-challenge.<domain>` mit dem Wert `gc-verify=<installation_id>`. Schlägt sie fehl → `status:"error"`, `code:"invalid"`, `field:"domain"`, Route wird nicht angelegt. (`?skip_dns_check=1` nur mit Scope `full-access`, für Tests.)

### 4.5 Zertifikate und Log
- `GET /certificates` → `{"ok":true,"certificates":[{"domain":"…","status":"valid|pending|error|paused","issuer":"Let's Encrypt","not_after":"ISO","error":"…|null","last_attempt":"ISO"}]}` (nur Domains der Installation; Quelle `tlsGuard`).
- `POST /certificates/:domain/retry` → `{"ok":true}`.
- `GET /access-log?since=ISO&limit=200` → `{"ok":true,"entries":[{"ts":"ISO","domain":"…","path":"/…","status":200,"method":"GET","duration_ms":12,"client_ip":"…","gateway_id":17}]}` (nur Domains der Installation, max. 1000).

## 5. Gateway-Konfiguration (Config-Pull)

### 5.1 Zusätzliche Felder in `GET /api/v1/gateway/config` für Container-Gateways
```json
{"transport":"direct","direct":{"port":8443},"profile":"container", …bisherige Felder…}
```
Die Routeneinträge behalten ihr Format; HTTP-Einträge bekommen optional `paths` (5.3). `config_hash` umfasst die neuen Felder (Paket `@callmetechie/gatecontrol-config-hash`; falls es Felder generisch hasht, reicht das; sonst neue Version mit `paths`).

### 5.2 Docker-DNS-Ziele und Host-Guard (Gateway)
Ziele sind Namen, die der Docker-Resolver `127.0.0.11` auflöst (Containername `<projekt>-<dienst>-<n>` oder Alias). Empfohlen (Spike, `tests/live/container-profile-spike.sh`): `<dienst>.<netz>` (z. B. `web.shop-prod_default`), eindeutig auch bei gleichen Dienstnamen in mehreren Projekten und mit allen Replikaten; Containernamen gehen ebenfalls. Ein bloßer Dienstname liefert still nur die Adresse aus einem der Netze. Vor jeder Verbindung prüft das Gateway: Die **aufgelöste** IP liegt in einem Subnetz eines eigenen Interfaces (Netze werden nachträglich angehängt: Liste bei jedem Aufruf frisch, höchstens 5 s gecacht). Sonst 502 und Log `target_outside_attached_networks`. Loopback, Link-Local, Metadaten-IP und das Netz `con10er-gc` (außer im Modus local für die API) sind immer gesperrt.

### 5.3 Pfad-Routen
HTTP-Eintrag: `"paths":[{"prefix":"/api","target_host":"…","target_port":3000,"strip_prefix":false}]`. Das Gateway wählt den **längsten passenden Präfix** (Segmentgrenze: `/api` passt auf `/api` und `/api/x`, nicht auf `/apix`), sonst das Standardziel. Caddy bleibt bei einer Route pro Domain. `strip_prefix:true` entfernt den Präfix vor der Weiterleitung.

## 6. Transporte

### 6.1 tunnel
Wie das Home-Gateway, nur im Bridge-Netz: wireguard-go im eigenen Netz-Namespace, Rechte nur `NET_ADMIN` + `/dev/net/tun`. Caddy → `<tunnel_ip>:<proxy_port>`, L4 → `<tunnel_ip>:<listen_port>`, Push → `<tunnel_ip>:<api_port>`.

### 6.2 direct (mTLS)
- **Gateway-CA** in GateControl (eigener Schlüssel, `data/gateway-ca/`, ECDSA P-256, 10 Jahre). Daraus: ein **Client-Zertifikat für GateControl** (Caddy und `mgmtCall`) und pro Gateway ein **Server-Zertifikat**.
- Das Gateway erzeugt beim ersten Start seinen Schlüssel selbst und holt sein Zertifikat mit `POST /api/v1/gateway/cert` (Auth `gc_gw_…`, Body `{"csr":"PEM"}` → `{"cert":"PEM","ca":"PEM","not_after":"ISO"}`), Laufzeit 90 Tage, Erneuerung ab 30 Tagen Rest. Der Schlüssel verlässt das Gateway nie.
- Listener `:<GC_DIRECT_PORT>` (Standard 8443) TLS 1.3, **Pflicht-Client-Zertifikat** der Gateway-CA mit CN `gatecontrol`. SNI-Demultiplex:
  - `http.gw.internal` → HTTP-Proxy (Host-Header = Routen-Domain)
  - `api.gw.internal` → Verwaltungs-API (`config-changed`, `status`, `probe`)
  - `l4-<routeId>.gw.internal` → TCP-Weiterleitung zum Ziel der L4-Route
- GateControl: Caddy `reverse_proxy` mit `transport.http.tls` (Client-Zertifikat, Root = Gateway-CA, `server_name` wie oben); L4 per caddy-l4 Upstream mit TLS und SNI. **Kein** WireGuard-Peer. Alle Stellen, die bisher die Tunnel-IP als Gateway-Adresse nutzen, laufen über `gatewayEndpoint(peerId)` → `{scheme, host, port, tls}`.
- UDP: nicht unterstützt.

### 6.3 local
Gateway im Docker-Netz `con10er-gc` (von CON10ER angelegt), Klartext. Es meldet im Herzschlag `local_address` (seine IP in `con10er-gc`). GateControl (Caddy im Host-Netz) wählt `http://<local_address>:<proxy_port>` und für L4 `<local_address>:<listen_port>` direkt an; Push ebenso. Nur erlaubt, wenn `local_address` in einem privaten Netz liegt. Kein Zertifikat, kein WireGuard.

### 6.4 Gemeinsam
Richtung Gateway → GateControl in allen Modi: HTTPS an `GC_SERVER_URL` mit `gc_gw_…`-Token (Config-Pull 300 s, `config/check`, Herzschlag 30 s, `rekey`). Herzschlag-Zusatzfelder: `profile`, `transport`, `networks` (Namen), `local_address`, `capabilities` (`profile-container`, `docker-dns`, `transport-direct`, `transport-local`, `path-routes`). Die Felder stehen oben im Herzschlag, `capabilities` zusätzlich wie bisher in `telemetry.capabilities`. `transport-direct`/`transport-local` meldet das Gateway nur für den aktiven Modus; im Modus tunnel kommt `udp-routes` dazu. Netznamen liest das Gateway ohne Docker-Socket aus dem PTR-Eintrag seiner Adressen (`<container>.<netz>.`, Docker-Resolver); Containernamen deshalb ohne Punkt.

## 7. Container-Gateway (Image)
- `GC_PROFILE=container` startet nur den Kern (Config, Sync, Proxy HTTP/TCP/UDP, API, Herzschlag, Rekey, Selbsttest). Keine Heimnetz-Module.
- Image `gatecontrol-gateway-container`, node:alpine, `wireguard-go` + `wireguard-tools`, nicht root (Benutzer `node`, UID 1000). **Ausnahme Modus tunnel:** Der Prozess läuft als UID 0, aber nur mit `NET_ADMIN` (alle anderen Capabilities entzogen, `no-new-privileges`, `read_only`). Rechte nach `wg-quick up` abgeben ist nicht möglich, weil das `SETUID`/`SETGID` bräuchte, die bewusst fehlen; `wg show` (Selbsttest) braucht die Rechte weiter.
- `/config` gehört `node`, Gruppe `root`, Modus `0770`. Die `gateway.env` gehört dem Benutzer des Modus: tunnel UID 0, direct/local UID 1000 (Modus `0600`). CON10ER setzt Besitzer und Modus im Tar-Kopf der Archive-API entsprechend; bei einem Wechsel des Modus schreibt es die Datei neu.
- Volumes: `/config` (gateway.env, Schlüssel, Zertifikat), sonst `read_only`.
- Ports im Container: `proxy_port` 8080 (HTTP), `api_port` 9876, `GC_DIRECT_PORT` 8443. CON10ER veröffentlicht nur im Modus direct den Port 8443 auf dem Host.
- Healthcheck: `GET /api/status` auf `api_port` (lokal), liefert `{"ok":true,"transport":"…","paired":bool,"server_reachable":bool,"version":"…"}`. Ohne `X-Gateway-Token` nur von `127.0.0.1` (auch vor der Kopplung, dann `paired:false`); mit Token (über Tunnel, `api.gw.internal` oder `local_address`) wie bisher der Selbsttest, ergänzt um dieselben Felder. `selfUpdate` antwortet `200 {"ok":true,"skipped":"managed","managed":true}`.

## 8. Präzisierungen aus der Server-Umsetzung (V0.1, 15.12.2026)

Beim Bau des GateControl-Servers festgelegt; ergänzt den Vertrag, ohne ihm zu widersprechen. Die Kopien in gatecontrol-gateway und CON10ER sind nachzuziehen.

1. **config_hash (§5.1/§5.3).** Das Paket `@callmetechie/gatecontrol-config-hash` hasht nicht generisch (sein Schema verwirft unbekannte Felder). Ab **1.4.0** kennt es `routes[].paths` (`prefix`, `target_host`, `target_port`, `strip_prefix` als boolean, alle Pflicht, höchstens 32) und oben `profile`, `transport`, `direct: {port}` — alle nullish ohne Vorgabewert, `CONFIG_HASH_VERSION` bleibt 2, alte Hashes bleiben gleich. Der Server schreibt die Felder genau so in die Gateway-Config (Pfade nach `prefix` sortiert) und verlangt `^1.4.0`.
2. **`GC_DIRECT_PORT`** ist der Port aus `endpoint.port` (Standard 8443). CON10ER veröffentlicht ihn 1:1 (`<port>:<port>`).
3. **`POST /gateways`** antwortet `201` für ein neues Gateway, `200` für ein vorhandenes `external_ref`. Der Peer-Name ist in GateControl eindeutig; bei Kollision hängt GateControl `-2`, `-3` … an.
4. **`PATCH /gateways/:id`** mit geändertem `transport` liefert zusätzlich `pairing` (neuer Kopplungscode). Die neue `gateway.env` (bei `tunnel` mit WireGuard-Schlüsseln) holt CON10ER damit über `/api/v1/gateway/pair`. Ein Wechsel nach `direct` wird abgelehnt (`invalid`, `field: transport`), solange UDP-Routen auf das Gateway zeigen.
5. **`PUT /routes`**: `config_hash` ist der Hash über die gespeicherten RouteSpecs der Installation (nicht der Gateway-Config). Scheitert der Caddy-Abgleich, wird alles zurückgerollt; jede geänderte Route meldet dann `status:"error"`, `code:"invalid"`. Die Domain-Prüfung gilt für jede Route mit `domain` (auch L4). Ein Konflikt mit dem Hostnamen gilt für jede fremde Route mit diesem Namen; innerhalb der Installation nur HTTP ↔ HTTP.
6. **`route_login` und `ip_allow`** setzt GateControl beim Anlegen und danach nur, wenn CON10ER den Wert ändert. Änderungen in GateControl dazwischen bleiben.
7. **`locked_field`** in GateControls eigener Routen-API hat deren Format: `{"ok":false,"error":"<Text>","code":"locked_field","field":"<Feld>"}` (HTTP 409). Gesperrt sind auch Ein/Aus (`/toggle`, `/batch`, `/bulk`), Löschen (`DELETE`, `field: route`) und `/relocate`. Ein unveränderter Wert eines gesperrten Felds (das Formular schickt alles) ist erlaubt.
8. **Heartbeat-Felder** dürfen oben oder unter `telemetry` stehen. `local_address` übernimmt GateControl nur als private IPv4 oder ULA.
9. **Pools**: Gateways mit `transport=direct` nimmt ein Gateway-Pool nicht als Ziel (ein Caddy-Handler, ein Transport).
10. **Rekey** (WireGuard-Schlüssel) gibt es nur im Modus tunnel; bei direct/local lehnt der Server ihn ab (`not_tunnel`), das Gateway erneuert stattdessen sein Zertifikat über `POST /api/v1/gateway/cert`.
11. **Zielnamen** `target.host` erlauben `[a-zA-Z0-9._-]`, also auch `<dienst>.<netz>` mit Unterstrich (z. B. `web.shop-prod_default`).

## 9. Tests (Vertragstests)
- GateControl: API-Tests für Scope-Grenzen (fremde Installation → 403), Konflikte, gesperrte Felder (409 `locked_field` in der normalen Routen-API für verwaltete Routen), `PUT /routes` idempotent (zweiter Aufruf → alle `unchanged`).
- Gateway: Router (längster Präfix), Host-Guard (169.254.169.254, 127.0.0.1, Host-IP abgelehnt), SNI-Demux, mTLS ohne/mit falschem Zertifikat abgelehnt.
- CON10ER: httptest-Mock dieses Vertrags, Abgleich-Diff, Modus-Vorschlag.

## 10. Ergänzungen V0.2 (15.12.2026): Lücken aus dem Mockup-Abgleich

Gilt zusätzlich zu §1–§9, `api_level` bleibt 1. Alle Felder sind additiv. Ein Client erkennt die Ergänzungen an der Capability `con10er-v0.2` in `GET info`. Fehlt sie, zeigt der Client die Werte als „unbekannt“ an.

### 10.1 `GET /info`
Neu ist `token: {"created_at":"ISO","created_by":"admin","scope":"integration","last_used_at":"ISO|null"}`. Es beschreibt das aufrufende Token.

### 10.2 Gateway-Objekt
Neu ist `requests_per_minute` (Zahl, Mittel der letzten 5 Minuten aus dem Zugriffslog, über alle verwalteten Routen dieses Gateways; `null`, wenn kein Log vorliegt).

### 10.3 `POST /gateways/:id/check`
Prüft synchron die Richtung GateControl → Gateway, mit Timeout 10 s. Die Antwort:
```json
{"ok":true,
 "gc_to_gateway":{"ok":true,"latency_ms":23,"error":null},
 "port_reachable":{"ok":true,"error":null},
 "probe":{"ok":true,"status":200,"error":null}}
```
- `gc_to_gateway`: Ein `mgmtCall` auf `status` über den aktiven Transport (tunnel: Tunnel-IP, direct: mTLS-Endpunkt mit SNI `api.gw.internal`, local: `local_address`).
- `port_reachable`: nur bei direct, nämlich ob ein TLS-Handshake auf `endpoint.host:port` von GateControl aus gelingt. Bei anderen Modi `null`.
- `probe`: Das Gateway beantwortet eine Probe-Anfrage auf seinem HTTP-Proxy mit dem Host-Header `probe.gw.internal`, und zwar ohne Weiterleitung, Antwort `200 {"ok":true,"gateway":"<name>"}`. GateControl ruft sie über denselben Weg wie echte Routen ab (Caddy-Upstream bzw. `http.gw.internal`). Damit sind Datenweg und Zertifikat des Gateways geprüft, ohne dass eine öffentliche Route nötig ist.
- Gateway offline → `503 gateway_offline`, aber trotzdem mit dem Objekt (Felder `ok:false`).
- Präzisierung: Beim Koppeln mit `profile: container` schreibt GateControl zusätzlich `GC_GATEWAY_NAME=<Gateway-Name>` in die `gateway.env`. Die Probe-Antwort (`"gateway":"<name>"`) nimmt diesen Wert, ohne ihn den Rechnernamen.

### 10.4 RouteSpec: WAF und TLS für L4
- `http.waf` (bool, optional): Wie bei `route_login` setzt GateControl `waf_enabled` nur **beim Anlegen** und wenn CON10ER den Wert ändert. Ohne die Lizenz `waf` gilt `status:"applied"` mit dem Hinweis `error:{"code":"license_limit","field":"waf"}` und die Route ohne WAF (kein Fehler für die Route selbst).
- `l4.tls` (`"none"|"terminate"`, Standard `none`): Bei `terminate` beendet GateControl TLS für `domain` mit einem eigenen ACME-Zertifikat (caddy-l4 `l4_tls_mode=terminate`) und leitet Klartext-TCP ans Gateway weiter. Dafür muss `domain` gesetzt sein und auf GateControl zeigen. Das Ergebnis meldet `tls` wie bei HTTP-Routen. `passthrough` gibt es für verwaltete Routen nicht.

### 10.5 Gateway: freigegebene Ziele außerhalb der Projektnetze
Als Ausnahme vom Host-Guard (§5.2) darf CON10ER genau eine Adresse freigeben, über die das Gateway die CON10ER-Oberfläche selbst erreicht: `GC_ALLOW_TARGETS=host.docker.internal:8443` in der `gateway.env`. CON10ER schreibt sie dazu; GateControl liefert sie nicht. Erlaubt ist eine kommagetrennte Liste von `host:port`, höchstens 4 Einträge. Erlaubt ist nur genau dieser Port. Die Auflösung von `host.docker.internal` (per `extra_hosts: host-gateway`) darf dabei auch die Bridge-Gateway-IP sein. Metadaten- und Link-Local-Adressen bleiben immer gesperrt.

## 11. Präzisierungen zu V0.2 aus der Server-Umsetzung

1. **`info.token.created_by`**: GateControl hält nicht fest, wer ein Token angelegt hat; Tokens legt nur eine Admin-Sitzung an. Der Wert ist der Benutzername des Token-Besitzers, ohne Besitzer `"admin"`. `scope` ist `integration`, bei einem Test-Token `full-access`.
2. **`requests_per_minute`**: Gezählt werden die Einträge des Zugriffslogs (Caddy `access.log`, nur HTTP) der letzten 5 Minuten für die Domains der verwalteten Routen dieses Gateways, geteilt durch 5 und auf eine Nachkommastelle gerundet. Wenn `access.log` fehlt, ist der Wert `null`. TCP-Routen tauchen im Zugriffslog nicht auf.
3. **`POST /gateways/:id/check`**:
   - `gc_to_gateway` ist ein `GET /api/status` an die Verwaltungs-API des Gateways. Der Status-Endpunkt des Gateways ist ein GET, `mgmtCall` sendet POST.
   - `probe` schickt GateControl selbst (nicht über Caddy) an dasselbe Ziel, das Caddy für echte Routen nutzt: Tunnel-IP bzw. `local_address` mit `proxy_port`, bei direct der mTLS-Endpunkt mit SNI `http.gw.internal` und Client-Zertifikat.
   - Alle drei Prüfungen laufen parallel, mit zusammen höchstens 10 s.
   - Bei `gc_to_gateway.ok=false` antwortet der Server mit `503 {"ok":false,"error":{"code":"gateway_offline",…},"gc_to_gateway":…,"port_reachable":…,"probe":…}`.
4. **Kanonische RouteSpec (Idempotenz)**: `http.waf` geht nur in den Vergleich ein, wenn CON10ER es schickt; `l4.tls` nur, wenn es `terminate` ist. Vorhandene Routen melden deshalb nach dem Update weiter `unchanged`. `GET /routes` liefert beide Felder immer.
5. **`l4.tls=terminate`**: Mehrere TLS-Einträge mit verschiedenen Domains dürfen sich einen Port teilen (SNI). Ein Konflikt besteht mit einem Klartext-Eintrag auf dem Port oder mit einem TLS-Eintrag derselben Domain. UDP mit `terminate` ist `invalid`.
6. **Rate-Limits der Integrations-API** (eigene Limiter statt des allgemeinen `apiLimiter`):
   - Mit gültigem Token zählt GateControl **pro Installation** (ein noch nicht gebundenes Token: pro Token), egal von welcher Adresse. Standard: 600 Anfragen in 5 Minuten (`GC_RATE_LIMIT_INTEGRATION`).
   - Ohne gültiges Token (`401 unauthorized`, `403 forbidden_scope`) zählt GateControl **pro IP**, streng. Standard: 20 in 15 Minuten (`GC_RATE_LIMIT_INTEGRATION_AUTH`).
   - Reihenfolge: zuerst der Token. Ein syntaktisch plausibler Token (`gc_` und Hex) wird geprüft, ein einzelner SHA-256-Lookup. Ein gültiger Token mit dem passenden Scope trifft nie auf die IP-Sperre. Nur abgewiesene Anfragen zählen pro IP und bekommen nach aufgebrauchtem Budget `429`. Fehlt der Token oder ist er nicht plausibel, gibt es keinen Lookup. Eine gesperrte IP sperrt also keinen legitimen Client im selben Netz oder NAT aus. Begründung: Ein Token hat 48 Zufallsbytes und lässt sich praktisch nicht erraten; die IP-Sperre bremst nur Last und Rauschen durch Fehlversuche.
   - Überschritten → `429 {"ok":false,"error":{"code":"rate_limited","message":"…"}}` mit den Kopfzeilen `RateLimit-*`. `rate_limited` ergänzt die Fehlertabelle in §4.
7. **`https_redirect: false`**: Der Name bekommt keine Umleitung von HTTP auf HTTPS. Er bleibt auf Port 80 im Klartext erreichbar. Über HTTPS ist er ebenfalls erreichbar, weil Caddy für jeden Routennamen ein Zertifikat holt. Caddys eigene automatische Umleitungen stehen hinter den Routen und greifen deshalb nicht. Geprüft mit Caddy 2.11.9 aus dem Labor-Image: HTTP-Anfrage an einen Namen mit `https_redirect:false` → `200`, mit `true` → `308`. `hsts` setzt weiterhin `https_redirect:true` voraus. `tls` in `GET /routes` und im `PUT`-Ergebnis sowie `GET /certificates` zeigen das Zertifikat, das GateControl für den Namen hält, auch ohne Umleitung.
