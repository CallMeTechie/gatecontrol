# Domain-Zonen: Schnittstellenvertrag

Status: umgesetzt (Branch `feat/domain-zones`); Abschnitt „Stand nach der Umsetzung“ am Ende listet, wo die Implementierung vom ursprünglichen Entwurf abweicht. Dieses Dokument ist die
verbindliche Schnittstelle zwischen Backend (`hosts`/`domainZones`), der neuen
Seite (`zones.njk`, `zones-page.js`, `domain-modal.js`) und dem herausgelösten
Eintrags-Editor (`entry-editor.js`). Wer davon abweicht, ändert zuerst dieses
Dokument.

Hintergrund und Entscheidungen: Umsetzungsplan „Domains & Routen“, Fassung 2.

## Begriffe

| Begriff | Speicherort | Bedeutung |
|---|---|---|
| Zone / Domain | `domains` | Basisdomain (z. B. `example.org`) mit Gateway und Standard-Zugriff |
| Host | `service_bundles` | Subdomain einer Zone (`@` = Basisdomain selbst). Alle Einträge eines Hosts gehen an **dieselbe LAN-Adresse** |
| Eintrag | `routes` | eine HTTP-Route oder L4-Weiterleitung (TCP/UDP) eines Hosts |

Invarianten nach der Umstellung:

- Jede Route (außer RDP-eigene L4-Routen, `rdp_routes.gateway_l4_route_id`) hat
  eine `bundle_id`. Ein Host mit einem einzigen Eintrag ist normal.
- Ein Host gehört zu höchstens einer Zone (`domain_id`, `NULL` = „Ohne Domain“).
- (`domain_id`, `subdomain`) ist eindeutig. Durchgesetzt in `hosts.js`, **nicht**
  per Index (ein Index würde bei Altlasten den Start blockieren).
- Das Gateway wird pro Zone gewählt. Alle Einträge aller Hosts der Zone tragen
  dieselben Ziel-Spalten, außer bei Hosts mit `gateway_override = 1`
  (Altbestand, nur über „Auf Domain-Gateway umstellen“ auflösbar, nie neu
  anlegbar).
- `routes` und die Caddy-Erzeugung bleiben unverändert.

## Datenbank (Migrationen, nur SQL)

Migrationen sind reines SQL (`src/db/migrations.js` führt nur `migration.sql`
aus). Keine Inline-`REFERENCES` (Konvention `migrationList.js:1052`).

### v68 `zones_hosts`

```sql
ALTER TABLE service_bundles ADD COLUMN domain_id INTEGER;
ALTER TABLE service_bundles ADD COLUMN subdomain TEXT;          -- '@' für die Basisdomain
ALTER TABLE service_bundles ADD COLUMN template TEXT;           -- 'printer'|'nas'|'proxmox'|'ssh'|NULL
ALTER TABLE service_bundles ADD COLUMN gateway_override INTEGER NOT NULL DEFAULT 0;
CREATE INDEX IF NOT EXISTS idx_bundles_domain ON service_bundles(domain_id, subdomain);
```

Backfill im selben SQL:
1. Für jede Route ohne `bundle_id`, die nicht RDP-eigen ist, einen Host anlegen
   (Name = Beschreibung, sonst Domain, sonst `Port <listen_port>`; `domain` =
   Routen-Domain) und die Route verknüpfen.
2. `domain_id` per längster Suffix-Übereinstimmung: `bundle.domain = d.domain OR
   bundle.domain LIKE '%.' || d.domain`, `ORDER BY length(d.domain) DESC LIMIT 1`.
3. `subdomain = '@'` bei Gleichheit, sonst der Präfix vor `'.' || d.domain`.

### v69 `zones_gateway`

```sql
ALTER TABLE domains ADD COLUMN gateway_kind TEXT;               -- 'gateway'|'pool'|'peer'|NULL
ALTER TABLE domains ADD COLUMN gateway_peer_id INTEGER;         -- kind gateway: Gateway-Peer; kind peer: Ziel-Peer
ALTER TABLE domains ADD COLUMN gateway_pool_id INTEGER;         -- kind pool
ALTER TABLE domains ADD COLUMN default_external_enabled INTEGER NOT NULL DEFAULT 0;
```

Backfill: pro Zone das häufigste Ziel aller Einträge ihrer Hosts.
Abbildung `routes` → Zone:
- `target_kind='gateway'` und `target_pool_id` gesetzt → `pool`, `gateway_pool_id`
- `target_kind='gateway'` sonst → `gateway`, `gateway_peer_id = target_peer_id`
- `target_kind='peer'` (oder NULL) → `peer`, `gateway_peer_id = peer_id`

`default_external_enabled` = Mehrheit von `routes.external_enabled` der Zone.
Danach `gateway_override = 1` für jeden Host, dessen Einträge ein anderes Ziel
haben als seine Zone.

### Start-Abgleich (`domainZones.reconcile()`, aufgerufen aus `domainBoot.js`)

Idempotent, darf nie den Start abbrechen (Fehler nur loggen):
- Routen ohne Host (neu entstanden, RDP-Ausschluss beachten) → Host anlegen.
- Hosts mit `domain_id IS NULL` und Domain mit öffentlicher TLD → Zone per
  `resolveZone()`; fehlt sie, `domains.seedPending(base)` und verknüpfen.
- Duplikate (`domain_id`, `subdomain`) → `logger.warn` mit Host-IDs.

## Backend-Services

### `src/services/domainZones.js`

- `resolveZone(fqdn) → { domain_id, domain, subdomain } | null` – längster
  Suffix gegen `domains` (alle Stati).
- `listZones() → { zones: Zone[], unassigned: Host[] }` – ein Query-Satz ohne N+1.
- `applyGateway(domainId, { kind, peer_id, pool_id })` – schreibt Zone +
  Ziel-Spalten aller Einträge aller Hosts ohne Override in einer Transaktion;
  Snapshot mit `routesRollback`; genau **ein** `withCaddySync`.
- `updateDefaults(domainId, { default_external_enabled })` – betrifft nur neue
  Einträge.
- `reconcile()` – siehe oben.

### `src/services/hosts.js`

- `create(domainId, input)`, `update(hostId, patch)`, `remove(hostId)`,
  `toggle(hostId, enabled)`, `addEntry(hostId, entry)`, `clearOverride(hostId)`,
  `setupScanToFolder(hostId, input)`.
- Intern über `serviceBundle.createBundle` bzw. `routes.create(..., {skipSync})`
  mit eigenem Snapshot/`withCaddySync`-Paar je Schreibpfad.
- **Prüft keine Lizenz** – das tun ausschließlich die API-Endpunkte.

### `src/services/hostTemplates.js`

`list() → Template[]`, `expand(templateId, params) → EntryInput[]`.
Vorlagen: `printer` (http 443 backend_https + tcp 631 + tcp 9100, Listen-Port-
Vorschlag wie `printerPreset.allocatePrintListenPort`), `nas` (http 5001
backend_https + tcp 22 mit freiem Listen-Port), `proxmox` (http 8006
backend_https), `ssh` (tcp 22 mit freiem Listen-Port).

### Echtzeit

Nach jeder Mutation in `routes`-Service, `hosts`, `domainZones`:
`eventBus.publish('routes', { domain_id, host_id })`. Client
`public/js/events.js` leitet `routes` als DOM-Event `gc:routes` weiter.

## API (`src/routes/api/domainZones.js`, unter `/api/v1`)

Alle Antworten `{ ok: true, ... }` bzw. Fehler `{ ok: false, error, code?, conflict? }`
im Stil der bestehenden Endpunkte. Portkonflikte: HTTP 409 mit
`code: 'BUNDLE_PORT_CONFLICT'` und `conflict: { port, conflictRouteId, suggestedPort }`.

| Methode | Pfad | Body | Antwort |
|---|---|---|---|
| GET | `/zones` | – | `{ zones, unassigned, gateways, pools }` |
| PUT | `/domains/:id/gateway` | `{ kind, peer_id?, pool_id? }` | `{ zone }` |
| PUT | `/domains/:id/defaults` | `{ default_external_enabled }` | `{ zone }` |
| POST | `/domains/:id/hosts` | `HostInput` (+ `external_enabled?`) | `{ host }` (201) |
| PUT | `/hosts/:id` | `{ description?, subdomain?, lan_host? }` | `{ host }` |
| DELETE | `/hosts/:id` | – | `{}` (löscht alle Einträge) |
| PUT | `/hosts/:id/toggle` | `{ enabled }` | `{ host }` |
| PUT | `/hosts/:id/gateway-override` | `{ override: false }` | `{ host }` |
| POST | `/hosts/:id/entries` | `EntryInput` | `{ entry }` (201) |
| POST | `/hosts/:id/scan-to-folder` | `ScanInput` | `{ egress_id, nas_route_id? }` |
| GET | `/host-templates` | – | `{ templates }` |

Einträge bearbeiten, schalten, löschen: weiter über `PUT/DELETE
/api/routes/:id`, `PUT /api/routes/:id/toggle`. Der letzte gelöschte Eintrag
löscht den Host (`cleanupEmptyBundles`).

Lizenz: `POST /domains/:id/hosts` → `checkCreateLicense` mit allen Einträgen
(wie `serviceBundles.js`); `POST /hosts/:id/entries` → `requireLimit` nach
Typ plus `gateway_tcp_routing`-Prüfung wie `routes.js`.

### Typen

```ts
type Zone = {
  domain_id: number; domain: string; verification: 'verified'|'pending'|'failed'|string;
  gateway: { kind: 'gateway'|'pool'|'peer'|null; peer_id: number|null; pool_id: number|null;
             name: string|null; ip: string|null; online: boolean|null };
  default_external_enabled: boolean;
  counts: { hosts: number; entries: number; http: number; l4: number; disabled: number };
  health: 'ok'|'degraded'|'down'|'disabled';   // schlechtester Host
  hosts: Host[];                               // '@' zuerst, dann alphabetisch
};
type Host = {
  id: number; domain_id: number|null; subdomain: string|null; fqdn: string|null;
  name: string; description: string|null; template: string|null;
  lan_host: string|null;                       // gemeinsame LAN-Adresse (null bei kind peer)
  gateway_override: boolean;
  entry_count: number; enabled_count: number;
  health: 'ok'|'degraded'|'down'|'disabled';
  entries: Entry[];                            // http zuerst, dann nach listen_port
};
// Entry = exakt eine Zeile wie aus GET /api/routes (stripRoute + baseUnverified),
// zusätzlich: rdp_owned: boolean, rdp_route_id: number|null
type HostInput = {
  subdomain: string;                           // '@' oder DNS-Label(s), ohne Basisdomain
  description?: string;
  lan_host?: string;                           // Pflicht bei kind gateway/pool
  template?: 'printer'|'nas'|'proxmox'|'ssh';
  entries?: EntryInput[];                      // Pflicht, wenn kein template
};
type EntryInput = {
  type: 'http'|'tcp'|'udp';
  target_port: number;
  listen_port?: number|string;                 // tcp/udp: Pflicht; Bereich '5000-5010' erlaubt
  backend_https?: boolean;                     // http
  tls_mode?: 'none'|'passthrough'|'terminate'; // tcp, Standard 'none'
  description?: string;
};
type ScanInput = { vip_ip: string; target: { mode: 'existing'; route_id: number }
                                        | { mode: 'new'; nas_ip: string; nas_gateway_peer_id: number } };
```

Eine Domain ohne Ziel übernimmt das Ziel ihrer ersten Adresse, aber nie deren
Öffnung ins Internet: `default_external_enabled` bleibt, wie es eingestellt ist.
Neue Einträge erben `external_enabled` von `zone.default_external_enabled`
und das Ziel von der Zone; `https_enabled` = 1 bei `type: 'http'`.

## Seite

- `/routes` rendert `zones.njk` mit `activeNav: 'routes'` und den Zusatz-Locals
  `gatewayPools` und `l4BlockedPorts`.
- Die frühere Routen-Liste (`routes.njk`, `routes.js`), ihre drei Wizards
  (Route, Service, Drucker) und die API-Aliase `/api/v1/service-bundles` und
  `/api/v1/printer-presets` sind entfernt. Die Services `serviceBundle.js` und
  `printerPreset.js` bleiben als Unterbau von `hosts.js`/`hostTemplates.js`.

## Frontend-Schnittstellen

### `window.GCZonesView` (`public/js/zones-view.js`)

Reine Funktionen, UMD wie `routes-view.js` (in Node testbar):
- `sortHosts(hosts)` – `@` zuerst, dann alphabetisch nach `subdomain`.
- `filterZones(zones, { q, type: 'http'|'l4'|null, access: 'external'|'internal'|null,
  state: 'disabled'|'problem'|null, gatewayKey: string|null }) → Zone[]`
  (Zonen ohne Treffer fallen weg; Suche über fqdn, description, lan_host, Ports).
- `entryChip(entry) → { proto: 'HTTPS'|'HTTP'|'TCP'|'UDP', out: string, in: string, note?: string }`.
- `summarize(zones) → { domains, hosts, l4, disabled }`.

### `window.GCEntryEditor` (`public/js/entry-editor.js`)

- `open(routeOrId, { context?: { host, zone }, section?: string, tab?: string, focus?: string, onSaved?, onChanged?, onDeleted? })`
  – lädt `GET /api/routes/:id`, wenn eine ID übergeben wird. `context` sind
  Host und Zone aus `GET /zones` (Kopfzeile, Weg der Verbindung, Ziel der
  Zone). `section` ist einer von `target`, `access`, `auth`, `security`,
  `reliability`, `headers`, `branding`, `diagnose` (`tab` nimmt die alten
  Namen `general`/`debug` an); `focus` ist die ID eines Blocks, der beim
  Öffnen ins Bild rollt (z. B. `edit-waf-block`).
  Das frühere `lockTarget` gibt es nicht mehr: Typ, Port außen, Protokoll und
  Port am Ziel sind bei jedem Eintrag änderbar; Gateway/Peer kommen bei
  Zonen-Hosts aus der Zone und werden nicht mitgeschickt (siehe „Redesign“).
- `close()`.
- Voraussetzungen auf der Seite: Partials `modals/route-edit.njk` und
  `modals/confirm.njk`, Skripte in dieser Reihenfolge:
  `/js/vendor/qrcode.min.js`, `routes-view.js`, `routeDomain.js`, `entry-editor.js`.
- `GCEntryEditor` exportiert nur `open` und `close`.

### Neue Seite

`templates/aurora/pages/zones.njk`, Skripte:
`zones-view.js`, `tls-ui.js`, `hsts-ui.js`, `secopt-ui.js`, `waf-ui.js`,
`domain-modal.js`, `host-dialogs.js`, `zones-page.js` (nach denen des Editors).
DOM wird mit dem `el()`-Builder-Muster aufgebaut (innerHTML ist per Hook
gesperrt). Globale Helfer aus `app.js`: `api.*`, `openModal`, `closeModal`,
`showToast`, `btnLoading`, `btnReset`, `escapeHtml`.

Sprachschlüssel: `zones.*`, `host.*`, `entry.*`, `template.*` in
`src/i18n/de.json` und `en.json`.

## Stand nach der Umsetzung

Abweichungen und Ergänzungen gegenüber dem Entwurf oben, so wie sie im Code stehen.

### Datenbank und Abgleich

- **v68-Backfill:** Eine Route ohne Host tritt einem vorhandenen Host derselben
  Domain bei (L4 immer, HTTP nur, wenn der Host noch keine HTTP-Route hat).
  Mehrere hostlose Routen derselben Domain teilen sich einen neuen Host.
- **Suffix-Vergleich:** `substr(lower(domain), -len-1) = '.' || d.domain` statt
  `LIKE`. Damit zählen nur ganze Labels, und `_`/`%` wirken nicht als Platzhalter.
- **Gateway-Mehrheit:** Grundlage ist `COALESCE(original_peer_id, target_peer_id)`.
  Eine Route mitten im Failover zählt so für ihr eigentliches Gateway.
- **`default_external_enabled`:** zählt nur bei echter Mehrheit, ein Gleichstand
  ergibt 0.
- **`reconcile()` erledigt zusätzlich:**
  - RDP-eigene L4-Routen aus Hosts herauslösen;
  - Hosts mit verwaistem `domain_id` lösen;
  - fehlendes `subdomain` nachtragen;
  - leere Zonen auf das Mehrheitsziel ihrer Einträge setzen.

### API

- **Fehlercodes:** `HOST_EXISTS`, `DOMAIN_CONFLICT`, `HOST_HAS_HTTP` und
  `BUNDLE_PORT_CONFLICT` (409, mit `conflict`); `DOMAIN_UNVERIFIED`,
  `DOMAIN_COLLISION`, `ZONE_NO_GATEWAY`, `LAN_HOST_REQUIRED` und
  `UDP_VIA_GATEWAY` (400, übersetzter Text); `NOT_FOUND` (404).
- **UDP über ein Gateway** (`src/services/gatewayUdp.js`, Gateway-Seite:
  gatecontrol-gateway `docs/udp.md`): Ein Gateway leitet UDP weiter, wenn es
  im Heartbeat die Capability `udp-routes` nennt (`telemetry.capabilities`,
  ab Gateway 1.40.0 = `MIN_GATEWAY_UDP`, nur für den Hinweistext; seit 1.21.0
  meldet jedes Gateway seine Capabilities). Ein UDP-Eintrag auf einem
  Gateway-Ziel braucht dieses Gateway, auf einem Pool mindestens ein Mitglied
  mit der Capability – sonst 400 `UDP_VIA_GATEWAY` mit übersetztem Hinweis
  „Gateway aktualisieren (ab Version …)“ (`error.routes.udp_via_gateway`,
  beim Pool `error.routes.udp_via_pool`): beim Anlegen eines Hosts, beim
  Hinzufügen eines Eintrags, bei `POST/PUT /api/routes` (Feldfehler
  `l4_protocol`) und beim Zielwechsel der Domain / „Override lösen“. Ein
  Zielwechsel lehnt nur Einträge ab, die dabei ihre Wirkung verlören
  (Peer-Ziel oder ein Gateway mit UDP); eine ältere Zeile hinter einem Gateway
  ohne UDP bleibt bearbeitbar, solange ihr Ziel eines ohne UDP bleibt.
  Config-Pull: nur ein Gateway mit der Capability bekommt die UDP-Einträge –
  als eigenes Feld `udp_routes: [{ id, listen_port, target_lan_host,
  target_lan_port }]`, nie in `l4_routes`; der Hash nimmt es nach `features`
  dazu (`sha256(h + '\nudp_routes\n' + stableJson(udp_routes))`, gleich im
  Gateway). Nach dem Update meldet der nächste Heartbeat die Capability, der
  Hash ändert sich, das Gateway holt die Einträge – bestehende UDP-Einträge
  wirken ohne Zutun. Caddy gibt den UDP-Eintrag eines Pools nur an Mitglieder
  mit UDP (`resolveRouteUpstreams`, die übrigen zählen dafür als „down“).
  Listen: `gateway_udp` (true/false) an jedem TCP/UDP-Eintrag mit Gateway-Ziel,
  `zone.gateway.udp` am Ziel der Domain; die Notiz „wirkt noch nicht“ steht an
  UDP-Einträgen mit `gateway_udp: false` (`V.isUdpWithoutEffect`). Caddy wählt
  für UDP-Einträge das Upstream-Netz ausdrücklich (`udp/host:port`,
  `l4.upstreamDial`) – ohne Präfix wählt caddy-l4 TCP. Broadcast/Multicast
  leitet das Gateway bewusst nicht weiter.
- **`applyGateway`:** beendet laufende Failover (`original_peer_id` wird
  geleert). Wechsel von Peer auf Gateway oder Pool verlangt, dass jeder Eintrag
  eine LAN-Adresse hat.
- **`PUT /hosts/:id`:**
  - Eine neue Beschreibung ändert auch den Kartentitel (`name`).
  - Beim Umbenennen wandern TLS-lose L4-Einträge mit, deren Domain der alte
    FQDN war.
  - Die Domain-Policy akzeptiert mehrstufige Basisdomains, wenn die Zone
    verifiziert ist.
- **`POST /hosts/:id/entries`:** Ein Host mit `gateway_override` oder ohne Zone
  behält sein eigenes Ziel.
- **`POST /hosts/:id/scan-to-folder`:** antwortet mit 200. Optional nimmt der
  Endpunkt `vip_prefix` an, `nas_peer_id` gilt als Alias.
- **`POST /domains/:id/hosts`:** Mit `template` und ohne `entries` erzeugt der
  Server die Einträge (samt vorgeschlagenen Listen-Ports). Kommt beides, gilt
  `entries`.
- **Zusätzliche Felder:**
  - `entry.health`;
  - `host.target` (`{kind, peer_id, pool_id, name, ip, online}`);
  - RDP-Einträge ohne passenden Host erscheinen in `unassigned` als Pseudo-Host
    mit `id: null` und `template: 'rdp'`, ohne Host-Aktionen.
- **`gateways` in `GET /zones`:** `{id, name, ip, online}`.
- **Token-Scopes:** `/zones`, `/domains`, `/hosts` und `/host-templates` gehören
  zum Scope `routes`.

### Frontend

- **Übersetzungen:** Die Seite reicht ihre Strings als JSON-Block `#zones-i18n`
  weiter und mischt sie in `GC.t`.
- **Zusätzliche Globals:** `GCZonesPage` (`reload`, `openDomain`, `openHost`,
  `openNewHost`, `openAddDomain`, `getData`, `flashHost`, `selection`),
  `GCDomainModal` („Domain-Einstellungen“), `GCHostDialogs` („Host bearbeiten“,
  „Neuer Host“, `openOptions`), `GCZonesUI` (Dialog-, Menü- und DOM-Helfer).
- **`GCEntryEditor`:**
  - `open()` gibt ein Promise zurück.
  - Es gibt zusätzlich die Option `onChanged`. `onDeleted` wird angenommen, aber
    der Editor hat keinen Löschen-Knopf.
  - Der Editor bindet den seitenweiten Tooltip-Handler, geschützt durch
    `window.__gcTipsBound`.
- **Filter:** Typ, Zugriff und „deaktiviert“ müssen auf denselben Eintrag
  zutreffen.
- **Mobil:** Der FAB „Route hinzufügen“ öffnet auf der Zonen-Seite „Domain
  hinzufügen“.

## Redesign „Domains & Routen“ (Seite und Dialoge)

### Seite

- Kopf mit Zusammenfassung (Domains · Hosts · Weiterleitungen · deaktiviert;
  ersetzt die frühere KPI-Leiste), „Domain hinzufügen“, „Neuer Host“.
- Werkzeugleiste: Suche, Typ (Alle / HTTPS / TCP-UDP, `aria-pressed`),
  Status-Auswahl (gestört, deaktiviert, extern, intern), „Prüfen“
  (Risiko-Filter), Gateway-Auswahl ab zwei Gateways, alles zuklappen. Der
  Zustand steht im URL-Hash (`filtersToHash`; Status füllt `state` bzw.
  `access`).
- Zonen-Karten: Kopf mit DNS-Tag, Gateway-Pille, Kennzahlen, „Host hinzufügen“
  und „Domain-Einstellungen“. Je Host eine Zeile mit einer Zeile pro
  Weiterleitung („Port außen → Ziel im LAN“ plus Hinweise), Zugriff + Schild,
  Status, „Bearbeiten“ und ⋯-Menü; unten „Weiteren Host in … anlegen“.
  Mehrfachauswahl/Sammelaktionen, „… N weitere Hosts“, Deep-Links
  `?domain=&host=` und SSE-Aktualisierung bleiben.

### „Host bearbeiten“ (`host-dialogs.js`)

- Subdomain, Beschreibung, LAN-Adresse (Peer-Zonen: Ziel schreibgeschützt),
  Host-Aktionen (Alias-Namen, öffnen, Scan-to-Folder, Override lösen).
- Weiterleitungen inline änderbar (Typ, Port außen, Port am Ziel, Name, an/aus);
  „Speichern“ schickt zuerst `PUT /hosts/:id`, dann je geänderter Weiterleitung
  `PUT /api/routes/:id` (`V.hostSavePlan`). Gateway-Ziele bekommen
  `target_port` **und** `target_lan_port`. Ein belegter Port zeigt den
  Vorschlag des Servers. Löschen einer Weiterleitung und „Host löschen“ fragen
  nach. Unberührte Entwürfe folgen neuen Daten (SSE, Eintrags-Editor).
- „Weiterleitung hinzufügen“ lädt die Seitendaten auch nach einem Fehler neu.
  Steht der Eintrag danach in den Daten (Antwort verloren, oder angelegt und
  ein späterer Schritt scheiterte), schließt das Formular und der Fehler
  erscheint nur als Hinweis („… ist angelegt – aber: …“) – ein zweiter Klick
  legt nichts doppelt an. „Neuer Host“ ebenso (Host mit der gewünschten
  Adresse, der vorher nicht da war).
- Löschen: `DELETE /api/routes/:id` wartet höchstens
  `GC_CADDY_ANSWER_BUDGET_MS` (Standard 3000) auf den Caddy-Sync. Danach 202
  `{ ok: true, pending: true }` („gelöscht – wird noch übernommen“); der Sync
  läuft mit demselben Rollback weiter. Scheitert er, ist die Zeile wieder da,
  und das Routen-Ereignis trägt `sync: 'failed'` + `route_id` → Hinweis
  „Löschen konnte nicht übernommen werden“. „Host löschen“
  (`DELETE /api/v1/hosts/:id`, alle Einträge in einem Batch-Sync) hält dasselbe
  Budget ein: 202 `{ ok: true, pending: true }`, scheitert der Sync danach,
  sind alle Einträge (und der Host) wieder da und das Routen-Ereignis trägt je
  Eintrag `sync: 'failed'` + `route_id` + `host_id` → ein Hinweis pro Host.
  Bis zum Routen-Ereignis des Hosts (höchstens 60 s) bleibt er auf der Seite
  ausgeblendet – solange der Sync läuft, steht die Host-Zeile noch ohne
  Einträge in den Daten. `POST /api/routes/batch` mit `action: 'delete'`
  antwortet ebenso (202 `{ ok, pending, affected }`). Jeder Sync schreibt
  seine Phasen ins Log (`ms: { queue, read, build, load, verify, tls, total }`, ab 2 s als
  Warnung „Caddy config sync slow“).
- Zeilenmenü (`.rt-more`, `openMenu`): wandert beim Scrollen mit seinem Knopf
  mit und schließt erst, wenn der Knopf aus dem sichtbaren Bereich gescrollt
  ist; Scrollen im Menü selbst ändert nichts.

### „Neuer Host“

- Schritte Adresse (Subdomain, Domain, www-Alias), Gerät im LAN (LAN-Suche,
  Vorlagen), Weiterleitungen (mehrere Zeilen), Zugriff; daneben Vorschau und
  Prüfungen (DNS, Gateway, Zertifikat, Listen-Port frei/belegt/reserviert).
- Ein einziger `POST /domains/:id/hosts` mit `entries[]`; der Server prüft
  Ports, Lizenz (alle Einträge zusammen) und legt alles in einem Zug an
  (Rollback bei Fehlern). Neu: `external_enabled` (boolean) überschreibt den
  Standard der Zone.

### Eintrags-Editor

- Typ-Chip, „Weg der Verbindung“ (`V.entryFlow`), Bereichsnavigation mit
  Live-Zusammenfassung, Fußzeile mit Änderungsübersicht und Rückfrage vor dem
  Verwerfen. Bereiche: Ziel & Ports, Zugriff, Anmeldung, Sicherheit,
  Zuverlässigkeit, Header, Branding, Diagnose. HTTPS-Bereiche sind bei TCP/UDP
  ausgegraut („nur HTTPS“).
- Eigenes Gateway-Ziel: ein Feld mit den Gruppen „Gateways“ und
  „Gateway-Pools“ (Wert `pool:<id>`, Pools aus `GET /zones` → `pools`) wie
  beim RDP-„Home-Gateway“. Gespeichert wird `target_peer_id` oder
  `target_pool_id` + `target_peer_id: null` (der Server löscht das andere
  Ziel, #533); ein unveränderter Pool wird nicht mitgeschickt. Ohne Ziel
  (Gateway gelöscht) steht ein Hinweis am Feld, die 400 `TARGET_REQUIRED`
  des Servers landet als Feldfehler dort.
- UDP bei Gateway-Ziel: wählbar; der Hinweis sagt, dass das Gateway UDP
  können muss, und der Server lehnt sonst mit „Gateway aktualisieren“ ab
  (Feldfehler am Typ). Ein UDP-Eintrag hinter einem Gateway ohne UDP
  (`gateway_udp: false`) zeigt „wirkt noch nicht“, solange dasselbe Ziel
  gewählt ist.
- Das Overlay hängt am `<body>` (z-index 1050 über den großen Dialogen 1000,
  kleine Rückfragen 1100).
- Header: Vorlagen als Karten (Sicherheits-Header, CORS, CSP, neu:
  Reverse-Proxy-Infos, Nicht indexieren, Einbetten verbieten, Kein Caching,
  Server-Kennung verbergen, WebSocket-freundlich), getrennte Request- und
  Response-Listen; HSTS-Hinweis und CSP-Warnung bleiben.

### API-Änderungen

- **Typwechsel über `PUT /api/routes/:id`:** nach HTTP nur mit Domain
  (`TYPE_DOMAIN_REQUIRED`) und wenn der Host noch keine andere HTTP-Weiterleitung
  hat (409 `HOST_HAS_HTTP`); nach L4 nur mit Protokoll
  (`TYPE_PROTOCOL_REQUIRED`) und Listen-Port (`TYPE_LISTEN_PORT_REQUIRED`).
  Ein Typwechsel prüft die Lizenz des Zieltyps (403 mit `feature`). Ein
  L4-Eintrag ohne Domain bleibt in seinem Host.
- **Ports:** Bei Gateway-Zielen spiegeln sich `target_port` und
  `target_lan_port`. Ein belegter TLS-loser Listen-Port antwortet mit 409
  `BUNDLE_PORT_CONFLICT` und `conflict: { port, conflictRouteId, suggestedPort }`.
- **Domain-Policy:** Namen innerhalb einer verifizierten Zone (auch
  mehrstufige Basisdomains) sind zulässig.
- **Eigene Header (`custom_headers`):**
  - `-Name` entfernt einen Header: Request-Seite über `headers.request.delete`,
    Response-Seite über einen eigenen, verzögerten `headers`-Handler
    (`response.delete`, `deferred: true`), damit auch der `Server`-Header von
    Caddy selbst wegfällt.
  - Platzhalter: nur `{host}`, `{remote_host}` und `{scheme}` (Allow-List,
    werden zu `{http.request.host}`, `{http.request.remote.host}`,
    `{http.request.scheme}`). Jeder andere `{…}`-Ausdruck, CR/LF/NUL und mehr
    als 50 Header je Seite werden mit 400 `CUSTOM_HEADER_INVALID` abgelehnt;
    beim Erzeugen der Caddy-Konfiguration fallen ungültige Werte weg.
  - „WebSocket-freundlich“ setzt nur `X-Accel-Buffering: no` – Caddy leitet
    WebSockets ohnehin durch. „Reverse-Proxy-Infos“ nutzt `{scheme}` statt
    eines festen `https`.

### Entfernt

- Domain-Dialog mit Host-Karten, KPI-Leiste und Filter-Chips; die
  Schnelldialoge je Eintrag für HSTS/WAF (`GCHstsUI.entryTag`/`openEntryDialog`/
  `defaultsControl`/`openApplyDialog`, `GCWafUI.entryTag`/`openEntryDialog`) und
  der TLS-Profil-Select (`GCSecOptUI.tlsProfileControl`). HSTS und WAF werden im
  Eintrags-Editor bzw. in „Domain-Einstellungen“ bearbeitet.

### Nebenbei behobene bestehende Fehler

- **`PUT /api/v1/routes/:id`** lehnte die leere Domain einer L4-Route ohne TLS
  ab. Dadurch ließ sich keine solche Route bearbeiten.
- **`requireFeatureField`** blockte auch ausgeschaltete Felder. Auf Plänen ohne
  Komprimierung, Request-Debugging oder Bot-Blocker schlug damit jedes Speichern
  im Routen-Editor mit 403 fehl.
