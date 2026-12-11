# Haus-Failover – schwebende Router-Adresse für ausgewählte Geräte

Schritt 5 des Entwurfs „Notleitung, DHCP und Haus-Failover“. Ausgewählte
Geräte bekommen per DHCP eine schwebende Router-Adresse (VRRP) der Gateways.
Das Gateway, das sie hält, reicht ihren Verkehr normal an den Heimrouter
weiter und bei aktiver Notleitung über den Ersatzrouter (LTE) mit NAT.
Optional, standardmäßig aus, **eine** Adresse je Heimnetz – optional eine
zweite für die Lastverteilung (Schritt 6, [Abschnitt 10](#10-lastverteilung-mit-zwei-router-adressen-schritt-6)).

Baut auf: [feature-uplink-failover.md](feature-uplink-failover.md) (Schritt 1),
[feature-platform-check.md](feature-platform-check.md) (Schritt 2),
[feature-home-dhcp.md](feature-home-dhcp.md) (Schritte 3/4).
Gateway-Seite: gatecontrol-gateway `src/house/`, `docs/house-failover.md`.
Anleitung: Handbuch [Kapitel 10](handbuch/10-haus-failover.md) /
Guide [chapter 10](guide/10-house-failover.md). Prüfung von Hand:
[Testprotokoll](testprotokoll-notleitung.md), Teil 5 (Lastverteilung: Teil 6).

Code: `src/services/homeFailover.js` (Einstellungen, Prüfungen, Config-Pull,
Ereignisse, Meldungen, Ansicht, Takt), `src/routes/api/gatewayHouse.js`
(Admin-API), `public/js/gateway-house.js` + `gateway-house-kit.js` (Karte).
Dazu: `homeDhcp.js` (`features.dhcp.house`), `homeDns.js`
(`features.dns.ipv4Only`), `uplinkFailover.js` (Ereignisse `house_*`),
`gatewayFeatures.js` (`settings.house`, `writeHouse`, Kennwort nie im Log).

## 1. Einstellungen

Je Heimnetz **ein** Satz, gespeichert bei **einem** Gateway des Heimnetzes
(dem „Besitzer“: das Gateway, über das zuerst eingerichtet wurde) in
`gateway_features.settings.house`. Jedes Gateway des Heimnetzes zeigt und
ändert denselben Satz (`houseOf(id)` sucht im Heimnetz).

```js
settings.house = {
  stage: 'off' | 'on' | 'drain',   // drain: Rückfall läuft
  vip: '192.0.2.10',               // schwebende Router-Adresse
  members: [12, 13],               // Gateway-IDs; Reihenfolge = Priorität (150, 100, 50, 25), die erste = Hauptgateway
  devices: [{ mac, ip, name }],    // ≤ 64; ip aus Reservierung > Lease > Netzwerk-Wächter
  allowGuests: false,
  limitMb: 2048, dayLimitMb: 300, rateKbit: 2048,   // Topf „Geräte“ über LTE (0 = ohne)
  vrid: 10 … 49,                   // beim ersten Einschalten: 10 + (Heimnetz-Schlüssel % 40) – außerhalb 51 … 250 (Scan-Egress)
  auth: '8 Zeichen',               // VRRP-Kennwort, beim ersten Einschalten zufällig (crypto), nie in Ansicht/Log
  gen, stageAt, offAt,
}
```

`auth` erscheint **nur** im Config-Pull der Mitglieder. Ansicht, API-Antworten
(`/features`, Reiter „Netzwerk“) und Aktivitätslog maskieren es
(`gatewayFeatures.logged`).

## 2. Prüfungen

**Router-Adresse** (`vipProblems`): im Netz der DHCP-Rolle (nicht Netz-/
Broadcast-Adresse) → sonst `vip_outside`; nicht im DHCP-Bereich →
`vip_in_range`; frei → sonst `vip_taken`. Belegt sind: Heimrouter,
LAN-Adressen aller Gateways des Heimnetzes, Reservierungen, eigene DNS-Server
der DHCP-Einstellung, Leases aller DHCP-Gateways, Adressen des
Netzwerk-Wächters der letzten 30 Tage. Vorschlag (`suggestVip`): von oben nach
unten die erste freie Adresse außerhalb des Bereichs.

**Mitglieder** (`candidate`), Gründe:

| Grund | Bedeutung |
|---|---|
| `not_capable` | Fähigkeit `house-failover` fehlt (Gateway < 1.58.0) |
| `no_routing` / `no_vip` | Selbsttest `platformCheck.routing` / `.vip` nicht `ok: true` |
| `no_static` | keine feste Adresse (`addressState`) |
| `no_uplink` | Notleitung des Gateways aus |
| `no_net` / `other_net` | Heimnetz nicht gemeldet / anderes Netz oder anderer Heimrouter als die DHCP-Rolle |

Nur Gateways des Heimnetzes (`not_in_home`), höchstens 4.

**Geräte** (`resolveDevices`): MAC muss im Netzwerk-Wächter des Heimnetzes oder
als Reservierung bekannt sein (`device_unknown`); Gast nur mit
`allowGuests` (`guest_device`); Adresse im Netz, nicht Router-Adresse,
Heimrouter oder Gateway, keine doppelte (`device_address`).

**Einschalten** (`readiness`): DHCP durch GateControl `stage: 'on'`
(`dhcp_needed`), Router-Adresse ok, ≥ 1 Mitglied und alle bereit
(`members_required`, `member_not_ready`), ≥ 1 Gerät (`devices_required`),
DNS-Filter auf mindestens einem Mitglied (`dns_filter_needed` – Option 6 nennt
nur DNS-Filter der Gateways, nie den Heimrouter).

Im Betrieb (`stage: 'on'`) gelten dieselben Prüfungen für jede Änderung;
ein Mitglied, das schon dabei ist, bleibt auch offline (Gründe `no_static`,
`no_net` aus veralteter Telemetrie zählen dann nicht).

## 3. Config-Pull

`features.house` – nur für Mitglieder, nur `on`/`drain`:

```js
{ enabled: true, mode: 'on'|'drain', gen, vip, prefix /*des Heimnetzes*/, vrid, priority, peers: [LAN-Adressen der anderen Mitglieder],
  auth, router /*Heimrouter*/, devices: [IPv4], limitMb, dayLimitMb, rateKbit }
```

`features.dhcp.house` – für **jedes** DHCP-Gateway (primary, standby, backup;
gleiche Werte), nur `on`:

```js
{ router: vip, dns: [LAN-Adressen der Mitglieder mit DNS-Filter, ≤ 2], devices: [{ mac, ip }] }
```

`features.dns.ipv4Only` – nur für Mitglieder, nur `on`: die MACs der Geräte.

Alles andere ändert sich nicht – andere Gateways und ausgeschaltete Heimnetze
behalten ihren Hash. Nach jeder Änderung werden alle Betroffenen benachrichtigt
(alte und neue Mitglieder, die DHCP-Gateways).

## 4. Rückfall („Haus-Failover ausschalten“)

`POST …/house/disable` → `stage: 'drain'`, `offAt`. Ab sofort kein
`features.dhcp.house` mehr (DHCP nennt den Heimrouter), kein `ipv4Only`;
`features.house` bleibt mit `mode: 'drain'` – die Gateways halten die Adresse,
bis die Geräte gewechselt haben. `tick()` (jede Minute): alle Geräte haben eine
Lease mit `cltt ≥ offAt` (Verlängerung nach dem Ausschalten) **oder** die
Lease-Zeit bekannter Geräte ist vorbei → `stage: 'off'`, `features.house`
weg. `{ now: true }` beendet sofort.

## 5. Ereignisse und Meldungen

Die Gateways schicken `house_role`, `house_path`, `house_volume` mit dem
Bericht der Notleitung (`POST /api/v1/gateway/uplink`; gleiche `id`-Regel,
Zeile in `uplink_events`, Anzeige im Ereignisprotokoll der Notleitung).

| Ereignis | Felder |
|---|---|
| `house_role` | `role: master|backup|fault|off`, `was`, `path` |
| `house_path` | `path: lan|lte`, `master` |
| `house_volume` | `level: warn|exhausted`, `period: month|day`, `bytes`, `limitBytes` |

Je Heimnetz merkt sich der Server den Halter und den gemeldeten Weg
(`homeState`, nach einem Neustart aus den Zeilen rekonstruiert):

| Meldung (Aktivität) | Zeile | Priorität | Wann |
|---|---|---|---|
| „Haus-Failover aktiv über LTE“ (`house_lte`) | `house_state` | hoch | der Halter meldet `lte` (oder übernimmt im LTE-Weg), Heimnetz war `lan` |
| „Haus-Failover wieder normal“ (`house_normal`) | `house_state` | stumm (Recovery) | der Halter meldet `lan`, Heimnetz war `lte` – mit Dauer |
| „Router-Adresse gewechselt zu …“ (`house_router`) | `house_router` | hoch | ein anderes Mitglied meldet `master` als der bisherige Halter (nicht beim ersten Halter) |
| „80 % / verbraucht“ (`house_volume`) | `house_volume` | normal | `house_volume` eines Mitglieds |

Thema „network“ (Admins), Ziel `/gateways#gw/<id>/lte`, eine Meldung je
Heimnetz (`house:<home>`, `house-router:<home>`, `house-volume:<home>`). **Nie
Adressen** in Meldungen – nur Ort, Gateway-Namen, Anzahl, Volumen.

Hochstufen im Hausalarm: unverändert wie in Schritt 1 (Festnetz mit Ursache
„router“ und Hausalarm-Ereignis innerhalb ± 2 Min.).

## 6. Status (Karte)

Aus den Heartbeats der Mitglieder (`telemetry.house`, siehe Gateway-Doku):
**online** = `alive` **oder** Heartbeat innerhalb `gateway_down_threshold_s`
(Lehre aus Schritt 4: die Pool-Rückkehr hält `alive` während ihrer Wartezeit
auf 0). Halter = online-Mitglied mit `holds`; zwei Halter → `split`; kein
Mitglied online → `allOffline`. Volumen: Summe der Mitglieder, je Gerät über
`devBytes` (Reihenfolge wie `features.house.devices`).

## 7. Admin-API (nur Admin-Sitzung)

| Methode | Pfad | |
|---|---|---|
| GET | `/api/v1/gateways/:id/house` | Ansicht: Einstellungen (ohne Kennwort), Netz/DHCP, Prüfung der Adresse + Vorschlag, Kandidaten mit Gründen, Geräte des Netzwerk-Wächters (Gast, Hinweis `stream`, Vorschlag, Verbrauch heute), Status, Rückfall, Checkliste |
| PUT | `/api/v1/gateways/:id/house` | `{ vip?, members?, devices? (MACs), allowGuests?, limitMb?, dayLimitMb?, rateKbit? }` – unbekannte Felder (z. B. `auth`) → 400 |
| POST | `/api/v1/gateways/:id/house/enable` | Einschalten (409 mit dem ersten Grund) |
| POST | `/api/v1/gateways/:id/house/disable` | `{ now? }` Rückfall bzw. sofort aus |

Fehlercodes: `invalid`, `device_unknown`, `guest_device`, `device_address`,
`not_in_home`, `vip_required`, `vip_outside`, `vip_in_range` (400),
`vip_taken`, `dhcp_needed`, `member_not_ready`, `dns_filter_needed` (409),
`members_required`, `devices_required` (400), `not_found` (404).

## 8. Portal

Reiter „Notleitung & DHCP“ › Karte **„Haus-Failover“** (ersetzt die graue
Karte aus Schritt 2): Status (Router-Adresse, wer hält sie, Weg Festnetz/LTE,
Geräte, Volumen, Tabelle der Mitglieder mit Rolle, Priorität, Zustand),
Hinweise (zwei Halter, niemand erreichbar, Topf voll), Einstellungen
(Router-Adresse mit Prüfung und Vorschlag, Hauptgateway und Reserve – nur
geeignete wählbar, die anderen mit Grund –, Geräte mit „bei Ausfall über
LTE“, Gäste ausgeblendet, Grenzen), Checkliste vor dem Einschalten,
„Haus-Failover ausschalten“ mit Erklärung der Lease-Verlängerung, Fortschritt
des Rückfalls, „Jetzt ganz ausschalten“. Texte `ghf.*` (de/en). Das
Ereignisprotokoll der Notleitung zeigt die `house_*`-Zeilen.

## 9. Tests

* `tests/home_failover.test.js`: Prüfungen, Rollen, Geräte (Gast, unbekannt),
  Einschalten (Notleitung, DNS-Filter), Config-Pull aller drei Teile, kein
  anderer Hash, Kennwort nie in Ansicht oder Log, Status mit „online“ aus
  frischem Heartbeat, Ereignisse → Meldungen (einmal, idempotent, ohne
  Adressen), Rückfall bis „aus“, nur Admins.
* `tests/gateway_house_kit.test.js`: Regeln der Karte, alle Texte de/en, jeder
  Fehlercode mit Text, kein innerHTML, Seite lädt Skripte und Texte,
  Handbuch-Verweis.
* Browser-Szenario `gatewayhouse` (`tests/e2e/scenarios/40-gateway-house.js`).

## 10. Lastverteilung mit zwei Router-Adressen (Schritt 6)

Optional, standardmäßig aus, alles im Kern. Eine zweite schwebende Adresse B;
normal hält das Hauptgateway (`members[0]`) Adresse A und die erste Reserve
(`members[1]`) Adresse B. Die ausgewählten Geräte sind **fest** auf A oder B
verteilt. Fällt ein Gateway aus, hält das andere beide; kommt es zurück, holt
es seine Adresse nach `LB_PREEMPT_S` (60 s) zurück. **Keine** Umverteilung
nach Auslastung. Mit nur einem fähigen Gateway bleibt es bei einer Adresse wie
in Schritt 5. Gateway-Seite: `docs/house-failover.md` „Lastverteilung“.

### 10.1 Einstellungen (zusätzlich in `settings.house`)

```js
{
  lb: 'off' | 'on' | 'drain',     // drain: Rückfall „Lastverteilung aus“ läuft
  vipB: '192.0.2.11',             // Adresse B (Prüfung wie A, nie A)
  vridB: 10 … 49,                 // beim ersten Speichern von B: (vrid − 10 + 20) % 40 + 10 – nie die VRID von A
  lbAt, lbOffAt,                  // Zeitpunkte (Einschalten, Beginn des Rückfalls)
  devices: [{ mac, ip, name, via: 'A' | 'B' }],   // feste Verteilung
}
```

`lb` ist nur gültig mit `vipB`, `vridB` und mindestens zwei Mitgliedern
(sonst `off`). Schaltet sich das Haus-Failover ganz aus (`stage: 'off'`),
endet auch die Lastverteilung.

### 10.2 Prüfungen und Angebot

* **Angebot** (`lbCapable`): der Schalter erscheint nur, wenn mindestens zwei
  Gateways des Heimnetzes `routing` **und** `vip` bestanden haben, die
  Fähigkeit `house-lb` melden und **online** sind (`alive` **oder** frischer
  Heartbeat innerhalb `gateway_down_threshold_s`).
* **Adresse B** (`vipProblems(vipB, …, own = vipB, other = vip)`): dieselben
  Regeln wie A (`vip_outside`, `vip_in_range`, `vip_taken`), dazu
  `vip_taken`, wenn sie A ist; umgekehrt darf A nicht B werden. Vorschlag:
  `suggestVip` ohne A. Die Geräte dürfen keine der beiden Adressen haben.
* **Einschalten** (`lbReadiness`): `house_needed` (Haus-Failover nicht `on`),
  `lb_two_gateways` (kein Angebot), `lb_members_required` (< 2 Mitglieder),
  `lb_update` (Hauptgateway oder erste Reserve ohne `house-lb`),
  `lb_member_not_ready` (nicht bereit oder offline), `vip_b_required` bzw. die
  Codes der Adressprüfung.
* Im Betrieb: Hauptgateway/erste Reserve nur gegen Gateways mit `house-lb`
  tauschen; `vipB: ''` → `lb_on` (erst ausschalten).

### 10.3 Verteilung

* **Vorschlag** (`proposal`): abwechselnd A, B, A, … in der Reihenfolge der
  Geräte – beim Einschalten, wenn noch kein Gerät auf B steht, und mit
  `PUT { assign: 'auto' }`.
* **Je Gerät**: `PUT { assign: { <MAC>: 'A' | 'B' } }` (nur ausgewählte
  Geräte, sonst `device_unknown`).
* **Neue Geräte** (`keepVia`): bekannte behalten ihre Adresse, neue kommen an
  die Adresse mit weniger Geräten.
* Nichts verschiebt sich von selbst (kein Takt ändert `via`).

### 10.4 Config-Pull

`features.house` der Mitglieder bei `lb` `on`/`drain` zusätzlich:

```js
b: { vip: vipB, vrid: vridB, priority: PRIOS_B[idx] /* 100, 150, 50, 25 – gekreuzt */, devices: [IPv4 der Geräte auf B] },
preemptDelayS: 60,              // statt nopreempt: die normale Verteilung stellt sich wieder ein
block: 'day' | 'month',         // nur wenn der gemeinsame Topf voll ist (10.6)
```

`features.dhcp.house` (alle DHCP-Gateways, auch mit Ausfallschutz) nur bei
`lb: 'on'`: `routerB: vipB` und je Gerät `via`. Während des Rückfalls
(`drain`) fehlen beide → alle Geräte bekommen Option 3 = A, B bleibt aber im
`features.house` der Mitglieder.

### 10.5 Status und Meldungen

* `houseTel` liest zusätzlich `lb`, `vips[]` (B: `role`, `holds`), `blocked`,
  `problemB`. `holds`/`role` bleiben Adresse A.
* `status()`: je Mitglied `holdsB`, `roleB`, `priorityB`, `problemB`; dazu
  `holderB`, `splitB`, `blocked`. `path` ist `lte`, sobald ein Halter (A
  oder B) über LTE geht.
* Ereignisse `house_role` mit `vip: 'A'|'B'` (fehlt = A). Je Heimnetz merkt
  sich `homeState` die Halter beider Adressen.

| Meldung | Wann |
|---|---|
| „Adresse B übernommen von …“ (`house_router`, hoch) | ein anderes Mitglied hält B als bisher (ebenso A mit Lastverteilung) |
| „Adresse B wieder bei …“ (`house_router`) | das normale Gateway der Adresse hat sie zurückgeholt |
| „Haus-Failover aktiv über LTE“ / „wieder normal“ | wie Schritt 5; „wieder normal“ erst, wenn **kein** Halter mehr über LTE geht |
| „80 % / verbraucht“ (`house_volume`) mit „Der Topf gilt gemeinsam …“ | Summe der Mitglieder (10.6), einmal je Stufe und Zeitraum |

Nie Adressen in Meldungen – nur Ort, Gateway-Namen, „Adresse A/B“.

### 10.6 Gemeinsamer Topf „Geräte“

Mit Lastverteilung leiten zwei Gateways gleichzeitig über LTE; jedes zählt nur
seine eigenen Bytes. Der Server summiert (`potOf`): „heute“ eines Mitglieds
zählt nur, wenn sein letzter Bericht von heute ist (ein offline-Gateway trägt
den gestrigen Tag nicht weiter), ebenso der Monat. Summe ≥ Grenze → `block`
im Config-Pull aller Mitglieder (die Gateways sperren die Geräte über LTE).
`tick()` prüft jede Minute (`potTick`), meldet 80 % und „verbraucht“ einmal
und benachrichtigt die Mitglieder, wenn sich die Sperre ändert. Die eigenen
`house_volume`-Ereignisse der Gateways lösen dann keine Meldung aus. Neuer
Tag/Monat (die Zähler der Gateways beginnen neu) oder eine höhere Grenze heben
die Sperre auf. Ohne Lastverteilung bleibt es bei Schritt 5.

### 10.7 Rückfall „Lastverteilung aus“

`POST …/house/lb/disable` → `lb: 'drain'`, `lbOffAt` (ohne Geräte auf B
sofort `off`). DHCP nennt allen Geräten A; die Gateways halten B weiter.
`tick()`: alle Geräte auf B haben eine Lease mit `cltt ≥ lbOffAt` **oder** die
Lease-Zeit bekannter Geräte ist vorbei → `lb: 'off'`, `b` verschwindet aus dem
Config-Pull, keepalived lädt ohne B neu (A bleibt). `{ now: true }` → sofort
`off`.

### 10.8 Admin-API (nur Admin-Sitzung)

| Methode | Pfad | |
|---|---|---|
| PUT | `/api/v1/gateways/:id/house` | zusätzlich `{ vipB?, assign? }` – `assign: 'auto'` oder `{ MAC: 'A'|'B' }` |
| POST | `/api/v1/gateways/:id/house/lb/enable` | Einschalten (409/400 mit dem ersten Grund) |
| POST | `/api/v1/gateways/:id/house/lb/disable` | `{ now? }` Rückfall bzw. sofort aus |

`GET …/house` liefert zusätzlich `settings.lb/vipB/vridB/lbAt/lbOffAt`,
`settings.devices[].via`, `devices[].via` und `lb: { offered, ready, capable,
minGateway, vip: { problems, suggestion }, proposal, drain, preemptS, roles }`.

Fehlercodes zusätzlich: `lb_two_gateways`, `house_needed`, `lb_update`,
`lb_member_not_ready`, `lb_on` (409), `lb_members_required`,
`vip_b_required` (400).

### 10.9 Portal

Karte „Haus-Failover“, solange sie `on` ist: Abschnitt **„Lastverteilung (zwei
Router-Adressen)“** – Schalter (nur angeboten, sonst Hinweis mit Grund;
Einschalten fragt nach, Ausschalten öffnet den Rückfall-Dialog mit der
Lease-Verlängerung), „Normal: Adresse A bei …, Adresse B bei …“, Adresse B mit
derselben Schnellprüfung und Vorschlag, Liste vor dem Einschalten, Tabelle
„Verteilung der Geräte“ (Auswahl A/B je Gerät, ungespeicherte Zeilen markiert –
die Auswahl übersteht jedes Neuzeichnen –, „Verteilung speichern“, „Vorschlag
übernehmen“), Zähler je Adresse, Hinweise „wirkt bei der Lease-Verlängerung“
und „nicht schneller“; Fortschritt des Rückfalls, „Adresse B jetzt
entfernen“. Status: Adresse/Halter je Adresse, Abzeichen „verteilt“ / „ein
Gateway hält beide“ / „niemand hält Adresse B“ / „zwei halten Adresse B“,
Priorität „A / B“ je Gateway, Zustand „hält A und B“. Texte `ghf.lb.*`.

### 10.10 Tests

* `tests/home_failover_lb.test.js`: Angebot (zwei fähige Gateways, frischer
  Heartbeat zählt), Prüfung von B, nichts im Config-Pull vor dem Einschalten,
  gekreuzte Prioritäten, `preemptDelayS`, Kea-Option je Gerät, Vorschlag,
  Änderung je Gerät, neue Geräte gleichmäßig, Status je Adresse, „übernommen“/
  „wieder bei“, „wieder normal“ erst nach dem letzten Halter, gemeinsamer
  Topf, Rückfall bis „aus“, sofort aus, nur Admins.
* `tests/gateway_house_kit.test.js`: Regeln der Lastverteilung (Abzeichen,
  Zeile je Gateway, Liste, Verteilung, Prüfung von B, Rückfall), Texte de/en.
* Browser-Szenario `gatewayhouselb` (`tests/e2e/scenarios/41-gateway-house-lb.js`).
