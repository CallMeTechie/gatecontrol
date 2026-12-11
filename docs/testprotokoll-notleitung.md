# Testprotokoll Notleitung und Heimnetz-Bausteine: Synology DSM und Proxmox

Mit diesem Protokoll prüfst du **vorab**, ob deine Plattform die Notleitung
kann – bevor du sie im Portal einschaltest (Teil 1, Schritte 1–8). Teil 2
(Schritte 9–13) prüft die Bausteine der späteren Schritte: Weiterleiten mit NAT,
schwebende Router-Adresse (VRRP), DHCP und wer heute Adressen vergibt. Teil 3
(Schritte 14–21) prüft die Adressvergabe durch GateControl (DHCP-Rolle) – in einem
Testnetz, einem eigenen VLAN oder mit einem einzelnen Testgerät. Teil 4 (Schritte
22–29) prüft den Ausfallschutz mit zwei Gateways (einen abschalten, Leases
prüfen, Abgleich nach der Rückkehr). Teil 5 (Schritte 30–37) prüft das
Haus-Failover (schwebende Router-Adresse, Festnetz weg, Gateway weg, Rückfall).
Teil 6 (Schritte 38–45) prüft die Lastverteilung mit zwei Router-Adressen
(Verteilung, ein Gateway weg, Rückkehr, Rückfall).
Es gehört zum Entwurf
„Plattform-Tests vor dem Bau“ und ergänzt den Selbsttest des Gateways
(Reiter „Notleitung & DHCP“ → „Was dieses Gateway kann“).

Technik: [feature-uplink-failover.md](feature-uplink-failover.md),
[feature-platform-check.md](feature-platform-check.md),
[feature-home-dhcp.md](feature-home-dhcp.md). Handbuch:
[Kapitel 8](handbuch/08-notleitung.md), [Kapitel 9](handbuch/09-adressvergabe-dhcp.md),
[Kapitel 10](handbuch/10-haus-failover.md); [feature-house-failover.md](feature-house-failover.md).

**Dauer:** etwa 15 Minuten. **Risiko:** gering – jeder Schritt räumt am Ende auf.
Nichts davon ändert die Default-Route oder das übrige Heimnetz.

## Platzhalter

Ersetze in allen Befehlen:

| Platzhalter | Bedeutung | Beispiel (nur Beispiel!) |
|---|---|---|
| `<IF>` | Netzwerkschnittstelle des Heimnetzes | `eth0`, Synology mit Open vSwitch: `ovs_eth0`, LXC: `eth0` |
| `<ROUTER>` | feste LAN-Adresse des Ersatzrouters | `192.0.2.1` |
| `<EIGENE>` | freie Testadresse im Netz des Ersatzrouters | `192.0.2.250` |
| `<PRAEFIX>` | Präfix des Netzes des Ersatzrouters | `24` |
| `<SERVER>` | Name deines GateControl-Servers (ohne `https://`) | wie in der `gateway.env` (`GC_SERVER_URL`) |
| `<CONTAINER>` | Name des Gateway-Containers | `gatecontrol-gateway` |

Die Tabelle `7399` und die Priorität `7399` sind Prüfwerte, die GateControl selbst
nicht verwendet. `192.0.2.254` und `198.51.100.254` sind Adressen aus dem
Dokumentationsbereich, die nie in Gebrauch sind.

## Teil 1: Notleitung

## Vorbereitung

1. Ersatzrouter vorbereiten wie im [Handbuch, Schritt 8.2](handbuch/08-notleitung.md#82-ersatzrouter-vorbereiten-noch-nicht-ans-heimnetz)
   (feste Adresse, **DHCP aus**, WLAN aus) und per Kabel ans Heimnetz hängen.
2. Wo die Befehle laufen:
   - **Synology:** per SSH als Admin anmelden, dann `sudo -i`. Die Befehle laufen
     auf dem NAS selbst **und** – wichtiger – im Gateway-Container:
     `sudo docker exec -it <CONTAINER> sh`.
   - **Proxmox LXC (nativer Installer):** im Container (`pct enter <CTID>` auf dem
     Host) als root.
   - **Proxmox VM / Linux mit Docker:** im Gateway-Container
     (`docker exec -it <CONTAINER> sh`).
3. Schnittstelle finden: `ip -4 -o addr show` – die Zeile mit der Adresse deines
   Heimnetzes nennt `<IF>`.

## Schritt 1: Grunddaten

```sh
uname -r
ip -V
iptables -V
ip -4 -o addr show
ip -4 route show default
```

**Melden:** Kernel-Version, `ip`- und `iptables`-Version (legacy oder nf_tables),
Name von `<IF>`.

## Schritt 2: Policy-Routing (`ip rule`) und eigene Tabelle

```sh
ip -4 rule add from 192.0.2.254/32 lookup 7399 priority 7399 && echo RULE_OK
ip -4 rule show | grep 7399
ip -4 rule del from 192.0.2.254/32 lookup 7399 priority 7399
ip -4 route add unreachable 198.51.100.254/32 table 7399 && echo TABLE_OK
ip -4 route show table 7399
ip -4 route del unreachable 198.51.100.254/32 table 7399
```

**Erwartet:** `RULE_OK` und `TABLE_OK`. **Melden:** beide Zeilen bzw. die
Fehlermeldung (z. B. „Operation not supported“, „Operation not permitted“).

## Schritt 3: zweite Adresse und Ersatzrouter

```sh
ip -4 addr add <EIGENE>/<PRAEFIX> dev <IF> && echo ADDR_OK
ping -c 3 -I <EIGENE> <ROUTER>
```

**Erwartet:** `ADDR_OK`, drei Antworten. Die Adresse bleibt für Schritt 4 stehen.
**Melden:** ob die Adresse gesetzt wurde und wie viele Antworten kamen.

## Schritt 4: Weg zum Server über den Ersatzrouter

```sh
ip -4 route add <NETZ>/<PRAEFIX> dev <IF> src <EIGENE> table 7399
ip -4 route add default via <ROUTER> dev <IF> src <EIGENE> table 7399
ip -4 rule add from <EIGENE>/32 lookup 7399 priority 7399
```

`<NETZ>` ist die Netzadresse (bei `/24` die Router-Adresse mit `.0` am Ende).
Dann den Server **von der zweiten Adresse aus** abfragen. Mit `curl` (auf dem
NAS, auf Proxmox):

```sh
curl --interface <EIGENE> -sS -o /dev/null -w '%{http_code} %{time_total}s\n' https://<SERVER>/api/v1/gateway/uplink/test
```

Im Gateway-Container ohne `curl`:

```sh
node -e "require('https').get({host:'<SERVER>',path:'/api/v1/gateway/uplink/test',localAddress:'<EIGENE>'},r=>{console.log(r.statusCode);process.exit(0)}).on('error',e=>{console.log('ERR',e.code);process.exit(1)})"
```

**Erwartet:** `401` (ohne Token abgewiesen – aber der Weg über den
Mobilfunk funktioniert). **Melden:** Statuscode und Zeit bzw. die Fehlermeldung.

## Schritt 5: Datenzähler (iptables)

```sh
iptables -w -N GC_UPLINK_TEST && iptables -w -A GC_UPLINK_TEST -j RETURN
iptables -w -I OUTPUT 1 -s <EIGENE>/32 -j GC_UPLINK_TEST && echo COUNTER_OK
ping -c 3 -I <EIGENE> <ROUTER> >/dev/null
iptables -w -n -v -x -L GC_UPLINK_TEST
```

**Erwartet:** `COUNTER_OK` und in der `RETURN`-Zeile eine Byte-Zahl > 0.
**Melden:** die Ausgabe der letzten Zeile.

## Schritt 6: mit eingeschalteter Firewall

- **Synology:** „Systemsteuerung“ → „Sicherheit“ → „Firewall“ einschalten (wie im
  Alltag), dann Schritt 3 (nur `ping`) und Schritt 4 (nur `curl`/`node`)
  wiederholen.
- **Proxmox:** Ist im Netzwerkgerät des Containers „Firewall“ an, prüfe auf dem
  Host `pve-firewall status` und in der Container-Firewall die Option
  „IP-Filter“. Schritt 3 und 4 mit eingeschalteter Firewall wiederholen.

**Melden:** ob Ping und Abfrage mit Firewall genauso gehen. Wenn nicht: welche
Regel oder Option es verhindert.

## Schritt 7: aufräumen

```sh
iptables -w -D OUTPUT -s <EIGENE>/32 -j GC_UPLINK_TEST
iptables -w -F GC_UPLINK_TEST && iptables -w -X GC_UPLINK_TEST
ip -4 rule del from <EIGENE>/32 lookup 7399 priority 7399
ip -4 route flush table 7399
ip -4 addr del <EIGENE>/<PRAEFIX> dev <IF>
ip -4 rule show | grep -c 7399
```

**Erwartet:** die letzte Zeile gibt `0` aus.

## Schritt 8: Selbsttest im Portal

Gateway auf Version 1.54.0 oder neuer bringen, dann im Portal: „Gateways“ →
Gateway → Reiter **„Notleitung & DHCP“** → „Was dieses Gateway kann“.

**Melden:** steht „Ersatzleitung für den eigenen Tunnel“ mit Haken? Falls nein:
der angezeigte Grund. Und „Datenzähler: …“ (ganzer Verkehr oder nur Tunnel).

## Teil 2: Bausteine für DHCP und Haus-Failover

Diese Schritte prüfen von Hand, was der Selbsttest „Was dieses Gateway kann“
automatisch prüft ([feature-platform-check.md](feature-platform-check.md),
[Handbuch](handbuch/08-notleitung.md#was-mein-gateway-kann-selbsttest)):
Weiterleiten mit NAT, eine schwebende Router-Adresse (VRRP), DHCP und wer heute
Adressen vergibt. Dazu kommt, was der Selbsttest **nicht** prüfen kann: ob
VRRP zwischen zwei Gateways wirklich durch die Firewall kommt.

**Dauer:** etwa 20 Minuten. **Risiko:** gering. Jeder Schritt räumt am Ende
auf. Kein Schritt vergibt Adressen oder leitet Verkehr anderer Geräte um.
Schritt 12 braucht **zwei** Gateways (oder ein Gateway und einen zweiten
Linux-Rechner) im selben Heimnetz.

Zusätzliche Platzhalter:

| Platzhalter | Bedeutung | Beispiel (nur Beispiel!) |
|---|---|---|
| `<LAN-IP>` | LAN-Adresse dieses Gateways | `198.51.100.20` |
| `<PEER-IP>` | LAN-Adresse des zweiten Gateways (Schritt 12) | `198.51.100.21` |
| `<VIP>` | freie Adresse im Heimnetz, nur für den Test | `198.51.100.250` |

`<VIP>` muss wirklich frei sein: Sie darf weder im Bereich des DHCP-Servers
liegen noch einem Gerät gehören (`ping -c 2 <VIP>` darf nicht antworten).

## Schritt 9: Weiterleiten und NAT

```sh
cat /proc/sys/net/ipv4/ip_forward
cat /proc/net/ip_tables_names
iptables -V
iptables -w -n -L FORWARD | head -n 1
iptables -w -t nat -N GC_PROBE_TEST && \
  iptables -w -t nat -A GC_PROBE_TEST -s 192.0.2.253/32 -d 198.51.100.253/32 -j MASQUERADE && echo NAT_OK
iptables -w -t nat -F GC_PROBE_TEST; iptables -w -t nat -X GC_PROBE_TEST
```

Steht in `ip_tables_names` keine Zeile `nat`, legt der vorletzte Befehl die
nat-Tabelle an (sie bleibt bis zum Neustart geladen – harmlos, aber eine
Änderung). Dann stattdessen mit nftables prüfen, falls vorhanden:

```sh
nft add table ip gc_probe_test && nft add chain ip gc_probe_test probe && \
  nft add rule ip gc_probe_test probe ip saddr 192.0.2.253 ip daddr 198.51.100.253 masquerade && echo NFT_OK
nft delete table ip gc_probe_test
```

**Erwartet:** `NAT_OK` (oder `NFT_OK`). **Melden:** `ip_forward` (0/1), ob
`nat` geladen war, `iptables -V`, die FORWARD-Zeile (`policy ACCEPT` oder
`policy DROP`) und `NAT_OK`/`NFT_OK` bzw. die Fehlermeldung.

- **Synology:** DSM kennt nur legacy-iptables. Eine Meldung „Table does not
  exist“ oder „Couldn't load target MASQUERADE“ bitte wörtlich melden.
- **Proxmox LXC:** Fehlt `nat`, auf dem **Host** `modprobe iptable_nat` und
  den Schritt im Container wiederholen.

## Schritt 10: zusätzliche Adresse und gratuitous ARP

```sh
grep CapEff /proc/self/status
keepalived --version 2>&1 | head -n 1
ip -o link show dev <IF>
ip -4 addr add 192.0.2.252/32 dev <IF> scope host && echo VIPADDR_OK
ip -4 -o addr show dev <IF> | grep 192.0.2.252
ip -4 addr del 192.0.2.252/32 dev <IF>
```

**Erwartet:** `VIPADDR_OK`, in der Link-Zeile `MULTICAST` und `BROADCAST`.
**Melden:** `CapEff` (Zahl), keepalived-Version oder „nicht gefunden“, Flags der
Schnittstelle, `VIPADDR_OK` bzw. Fehler.

- **Proxmox LXC:** keepalived fehlt im nativen Installer –
  `apt install keepalived` (der Dienst bleibt aus) und wiederholen.

## Schritt 11: Port 67 (DHCP)

```sh
grep -i ':0043 ' /proc/net/udp && echo PORT67_BUSY || echo PORT67_FREE
grep -i ':0044 ' /proc/net/udp && echo PORT68_BUSY || echo PORT68_FREE
```

Auf dem Host (nicht im Container) zeigt `ss -lunp | grep -E ':(67|68) '`, wer
die Ports hält.

**Erwartet:** `PORT67_FREE`. **Melden:** beide Zeilen; bei `BUSY` den Dienst
aus `ss` (z. B. `dnsmasq`, das Synology-Paket „DHCP Server“, `dhclient`).

- **Synology:** Paket-Zentrum → ist „DHCP Server“ installiert? Systemsteuerung
  → Netzwerk → Netzwerkschnittstelle → Bearbeiten → „DHCP-Server“ an?
  **Nichts ausschalten**, nur melden.

## Schritt 12: VRRP zwischen zwei Gateways (Firewall)

Prüft, was der Selbsttest nicht kann: ob VRRP-Pakete (Protokoll 112) zwischen
zwei Gateways ankommen und die schwebende Adresse wechselt. Nur mit einer
**freien** `<VIP>`. Auf beiden Rechnern im Gateway-Container (Synology, Docker)
bzw. im LXC als root.

Datei `/tmp/gc-vrrp-test.conf` auf **Gateway A** (auf B dasselbe mit
`priority 100`, `unicast_src_ip <PEER-IP>` und `unicast_peer { <LAN-IP> }`):

```text
vrrp_instance GC_TEST {
  state BACKUP
  interface <IF>
  virtual_router_id 249
  priority 150
  advert_int 1
  nopreempt
  unicast_src_ip <LAN-IP>
  unicast_peer { <PEER-IP> }
  virtual_ipaddress { <VIP>/32 dev <IF> }
}
```

`virtual_router_id 249` nur verwenden, wenn im Heimnetz kein anderer
VRRP-Router mit dieser Nummer läuft. Dann auf beiden:

```sh
keepalived -n -l -D -f /tmp/gc-vrrp-test.conf -p /tmp/gc-vrrp.pid -r /tmp/gc-vrrp-r.pid
```

In einem zweiten Fenster `ip -4 addr show dev <IF> | grep <VIP>` auf beiden:
Genau **eines** der beiden hat `<VIP>`. Von einem dritten Gerät `ping <VIP>`
laufen lassen, dann keepalived auf dem Halter mit `Strg+C` beenden: Nach etwa
3–4 Sekunden hat das andere `<VIP>`, der Ping läuft nach ein bis zwei Verlusten
weiter.

**Aufräumen** (beide): keepalived beenden, dann

```sh
ip -4 addr del <VIP>/32 dev <IF> 2>/dev/null; rm -f /tmp/gc-vrrp-test.conf /tmp/gc-vrrp*.pid
```

**Melden:** ob genau einer die Adresse hatte, wie viele Pings beim Wechsel
fehlten und ob es mit eingeschalteter Firewall genauso geht.

- **Synology:** DSM-Firewall an? Dann eine Regel „Protokoll 112 von `<PEER-IP>`
  erlauben“ nötig? Melden.
- **Proxmox:** Firewall des Netzwerkgeräts an? „IP-Filter“ und „MAC-Filter“
  einzeln an/aus probieren und melden, was den Wechsel blockt.
- **VM:** im Hypervisor „MAC-Spoofing“/„Promiscuous Mode“ an oder aus?

## Schritt 13: Wer vergibt heute Adressen? / Selbsttest im Portal

Im Portal: „Gateways“ → Gateway → Reiter **„Notleitung & DHCP“** → „Was dieses
Gateway kann“ → **„Erneut prüfen“**. Nach etwa 10 Sekunden steht „Zuletzt
geprüft …“.

**Melden:** für jede Zeile („Ersatzleitung für den eigenen Tunnel“,
„Weiterleiten mit NAT“, „Schwebende Router-Adresse (VRRP)“, „DHCP-Server im
Heimnetz“) das Abzeichen und den angezeigten Grund, dazu „Wer vergibt heute
Adressen?“. Stimmt das mit den Schritten 9–12 überein? Danach prüfen, dass
nichts übrig ist:

```sh
ip -4 rule show | grep -c 7399
ip -4 -o addr show | grep -c '192\.0\.2\.25[23]'
iptables -w -t nat -S 2>/dev/null | grep -c GC_PROBE
nft list tables 2>/dev/null | grep -c gc_probe
```

**Erwartet:** viermal `0`.

## Teil 3: Adressvergabe durch GateControl (DHCP)

Ziel: die DHCP-Rolle einmal vollständig durchspielen, **ohne** das ganze
Heimnetz zu riskieren. Drei Wege, vom sichersten an:

| Weg | Aufbau | Wann |
|---|---|---|
| **A · Testnetz** | Ein kleiner Switch ohne Verbindung zum Heimnetz, daran ein Test-Gateway (Pi oder VM), ein „Heimrouter“ (beliebiger Router mit DHCP) und ein Testgerät (Laptop) | am sichersten, empfohlen beim ersten Mal |
| **B · eigenes VLAN** | Ein VLAN des Heimrouters bzw. Switches mit eigenem DHCP, darin Gateway und Testgerät | wenn das Netz VLANs kann |
| **C · ein Testgerät im Heimnetz** | Echte Umstellung im Heimnetz zu einer ruhigen Zeit, ein Laptop als erstes Testgerät, Rückfall bereit | wenn A und B nicht gehen |

Zusätzliche Platzhalter:

| Platzhalter | Bedeutung | Beispiel (nur Beispiel!) |
|---|---|---|
| `<GW>` | feste Adresse des Gateways | `198.51.100.20` |
| `<HEIMROUTER>` | Adresse des (Test-)Heimrouters | `198.51.100.1` |
| `<VON>`/`<BIS>` | DHCP-Bereich | `198.51.100.100` / `198.51.100.199` |
| `<TEST-IF>` | Netzwerkschnittstelle des Testgeräts | `eth0`, `en0` |

**Vorher notieren** (für den Rückfall): Bereich, Lease-Zeit und feste
Zuordnungen des Heimrouters.

## Schritt 14: feste Adresse des Gateways

Auf dem Gateway-Host:

```sh
ip -4 -o addr show dev <IF>
grep -i ':0044 ' /proc/net/udp && echo PORT68_BUSY || echo PORT68_FREE
```

**Erwartet:** in der Adresszeile `valid_lft forever` und **kein** `dynamic`;
`PORT68_FREE`. Im Portal unter „Was dieses Gateway kann“ › „Feste Adresse im
Heimnetz“: **geht**.
**Melden:** die Flags der Zeile (ohne Adresse), `PORT68_…`, Anzeige im Portal.

- **Synology:** vorher „Automatisch“ → nachher „Manuell“ – beide Zustände
  melden. Bei „Automatisch“ muss das Portal „Keine feste Adresse“ zeigen.

## Schritt 15: Dienst `dhcp`

```sh
docker compose --profile dhcp up -d
docker compose ps dhcp
docker inspect --format '{{.HostConfig.CapAdd}} {{.HostConfig.ReadonlyRootfs}}' $(docker compose ps -q dhcp)
docker compose exec dhcp kea-dhcp4 -v
```

**Erwartet:** `dhcp` läuft (`healthy` nach etwa einer Minute), Rechte
`[NET_RAW NET_BIND_SERVICE]` und `true`, eine Kea-Version. Im Assistenten
(Schritt 1): „Dienst ‚dhcp‘ läuft“. **Pi-Image:** entfällt – der Dienst wird
in Schritt 17 selbst angelegt.

## Schritt 16: Bereich und Reservierungen

Im Assistenten Schritt 2: Bereich `<VON>`–`<BIS>`, eine Ausnahme, Lease-Zeiten
lassen (3 Tage / 12 h). Schritt 3: „Aus dem Netzwerk-Wächter übernehmen“ – das
Testgerät mit seiner jetzigen Adresse reservieren (bei Weg C auch ein Gerät mit
Portfreigabe im Heimrouter), dazu ein Gast-Gerät, falls vorhanden.

**Melden:** Zahl der vorgeschlagenen Geräte, davon angehakt, Gäste, Geräte mit
wechselnder MAC; Fehlermeldungen, falls der Bereich abgelehnt wurde.

## Schritt 17: vorbereiten – Gegenprobe

Assistent Schritt 4 „Gateway-DHCP vorbereiten“. Nach höchstens 30 Sekunden:

**Erwartet:** „Vorbereitet. Der DHCP des Heimrouters ist zu sehen – der Schutz
funktioniert.“ Kea läuft **nicht**:

```sh
grep -i ':0043 ' /proc/net/udp && echo PORT67_BUSY || echo PORT67_FREE
```

→ `PORT67_FREE`. Steht dort „Kein anderer DHCP-Server zu sehen“, **abbrechen**
und melden (Firewall, anderes Netz).

## Schritt 18: Heimrouter aus, Gateway übernimmt

Assistent Schritt 5: erst **„Ich habe …“ anhaken und „Erledigt“ klicken, ohne**
den Heimrouter auszuschalten. **Erwartet:** „Wartet: der Heimrouter vergibt
noch Adressen“, keine kritische Meldung, `PORT67_FREE`.

Jetzt im (Test-)Heimrouter DHCP ausschalten. **Erwartet** nach höchstens
30 Sekunden: „DHCP läuft“, Mitteilung „DHCP läuft“ (Info), `PORT67_BUSY`.
**Melden:** Zeit vom Ausschalten bis „DHCP läuft“.

## Schritt 19: Testgerät bekommt eine Adresse

Testgerät neu verbinden (WLAN aus/an, Kabel ziehen/stecken) oder:

```sh
# Linux
sudo dhclient -r <TEST-IF> && sudo dhclient -v <TEST-IF>
# macOS
sudo ipconfig set <TEST-IF> DHCP
```

**Erwartet:** reservierte Adresse (bzw. eine aus dem Bereich ohne Ausnahme),
Router `<HEIMROUTER>`, DNS = `<GW>` bei eingeschaltetem DNS-Filter (sonst
`<HEIMROUTER>`), Lease 3 Tage (reserviert) bzw. 12 h. Im Portal: das Gerät in
„Aktive Leases“, Schritt 7 „Es klappt“.
**Melden:** Adresse reserviert ja/nein, Router/DNS wie erwartet, Lease-Zeit.

## Schritt 20: Schutz und Ausfälle

1. **Fremder Server im Betrieb:** DHCP im Heimrouter wieder **ein**schalten,
   30 Minuten warten (oder den Dienst neu starten:
   `docker compose restart dhcp`). **Erwartet:** kritische Meldung „Fremder
   DHCP-Server im Heimnetz“; nach dem Neustart startet Kea **nicht**
   („Kea startet nicht: ein anderer DHCP-Server antwortet“). DHCP im
   Heimrouter wieder aus → Kea startet, „DHCP wieder normal“.
2. **Update des Gateways** (oder `docker compose restart gateway`): Kea läuft
   weiter (`PORT67_BUSY` die ganze Zeit).
3. **Stromausfall nachstellen** (Host neu starten): Kea läuft nach dem Start
   wieder, auch wenn der Server nicht erreichbar ist.
4. **Gateway aus** (nur Weg A/B): Gerät behält seine Adresse; nach 5 Minuten
   „DHCP im Heimnetz ohne Server“.

**Melden:** je Punkt erwartet ja/nein, Auffälligkeiten.

## Schritt 21: Rückfall

Karte „DHCP“ › „Adressvergabe zurück an den Heimrouter“ › bestätigen, dann DHCP
im Heimrouter einschalten. **Erwartet:** `PORT67_FREE` binnen Sekunden,
Mitteilung „DHCP gestoppt“; Testgerät bekommt nach dem Neu-Verbinden wieder
eine Adresse vom Heimrouter. Die Lease-Datei bleibt:

```sh
docker compose exec dhcp ls -l /gc-dhcp/leases/
```

## Teil 4: Ausfallschutz mit zwei Gateways (DHCP-HA)

Ziel: zwei Gateways teilen sich die Adressvergabe (Kea hot-standby). Ein
Gateway abschalten, prüfen, dass das andere übernimmt und die Leases hat;
zurückschalten, prüfen, dass abgeglichen wird. Am sichersten wieder im
**Testnetz (Weg A)** oder **VLAN (Weg B)** aus Teil 3.

Voraussetzung: Teil 3 ist durch (ein Gateway vergibt, Schritt 19 ok), auf
**beiden** Gateways läuft die Version mit Ausfallschutz und der Dienst `dhcp`
wurde nach dem Update neu erstellt (`docker compose up -d dhcp`).

Zusätzliche Platzhalter:

| Platzhalter | Bedeutung | Beispiel (nur Beispiel!) |
|---|---|---|
| `<GW1>` | feste Adresse des ersten Gateways (primary) | `198.51.100.20` |
| `<GW2>` | feste Adresse des zweiten Gateways (standby) | `198.51.100.21` |
| `<MAC-NEU>` | MAC eines zweiten Testgeräts (oder des Testgeräts nach Wechsel) | `02:00:00:00:00:77` |

## Schritt 22: Uhrzeit und Port 8647

Auf **beiden** Gateways (Host):

```sh
date -u +%s
# Synology/Linux mit systemd:
timedatectl 2>/dev/null | grep -i synchron
```

Die beiden Zahlen dürfen höchstens ein paar Sekunden auseinanderliegen.

Port 8647 zwischen den Gateways (auf `<GW1>`, Dienst `dhcp` läuft, Ausfallschutz
noch aus):

```sh
docker compose exec dhcp node -e "require('net').createServer().listen(8647,'<GW1>',function(){console.log('LISTEN_OK');setTimeout(()=>process.exit(0),20000)})"
```

und gleichzeitig auf `<GW2>`:

```sh
docker compose exec dhcp node -e "const s=require('net').connect(8647,'<GW1>',()=>{console.log('CONNECT_OK');s.end()});s.on('error',e=>console.log('CONNECT_FAIL',e.code))"
```

**Erwartet:** `LISTEN_OK` und `CONNECT_OK`. `CONNECT_FAIL ETIMEDOUT` heißt:
Firewall blockt (Synology: Systemsteuerung › Sicherheit › Firewall, Regel für
Port 8647/TCP aus dem Heimnetz).

**Melden:** Zeitabweichung in s, `CONNECT_OK` ja/nein, mit Firewall an/aus.

## Schritt 23: Selbsttest „DHCP-Ausfallschutz“

Reiter „Notleitung & DHCP“ › „Was dieses Gateway kann“ › „Erneut prüfen“ – auf
beiden Gateways. **Erwartet:** Zeile „DHCP-Ausfallschutz“ mit Haken:
„HA-Hook von Kea vorhanden und ladbar“, „Partner: noch keiner“, „Uhrzeit
synchron“.

```sh
docker compose exec dhcp ls /usr/lib/kea/hooks/
```

**Erwartet:** `libdhcp_ha.so` und `libdhcp_lease_cmds.so`.

## Schritt 24: Ausfallschutz einschalten

Beim Gateway `<GW1>`: Karte „DHCP“ › „Ausfallschutz einrichten …“ › Standby =
`<GW2>` › Speichern. Nach ein bis zwei Minuten:

```sh
# auf <GW1> und <GW2>
docker compose logs --since 5m dhcp | grep -o 'HA_[A-Z_]*' | sort | uniq -c
ls -l /var/lib/docker/volumes/*dhcp-data*/_data/ha/ 2>/dev/null || docker compose exec dhcp ls -l /gc-dhcp/ha/
```

**Erwartet:**
- Karte: „Ausfallschutz aktiv“, `<GW1>` „antwortet“, `<GW2>` „bereit, bekommt
  jede Lease“, Lease-Abgleich „läuft“, Zeitabweichung unter 1 s.
- Im Protokoll u. a. `HA_STATE_TRANSITION`, `HA_SYNC_SUCCESSFUL` (auf `<GW2>`),
  `HA_LEASES_SYNC_LEASE_PAGE_RECEIVED`.
- `/gc-dhcp/ha/`: `cert.pem`, `key.pem`, `peers.pem`, alle `-rw-------`.
- Das Testgerät aus Teil 3 behält seine Adresse.

Prüfen, dass der Steuerkanal fremde Teilnehmer abweist (von einem dritten
Rechner im Heimnetz):

```sh
curl -sk --max-time 5 https://<GW1>:8647/ -d '{"command":"ha-heartbeat"}' ; echo "RC=$?"
```

**Erwartet:** keine Antwort mit `"result"`, sondern ein TLS-Fehler (`RC=35`
oder `56`): ohne Partner-Zertifikat kein Zugang.

## Schritt 25: Leases auf beiden

Testgerät neu verbinden (bzw. ein zweites Gerät), dann auf **beiden**:

```sh
docker compose exec dhcp sh -c "grep -i '<MAC-NEU>' /gc-dhcp/leases/kea-leases4.csv | tail -1"
```

**Erwartet:** dieselbe Adresse auf `<GW1>` und `<GW2>` (der standby bekommt jede
Lease sofort).

## Schritt 26: primary abschalten

Auf `<GW1>`: `docker compose stop dhcp` (oder das Gerät ausschalten). Zeit
nehmen.

**Erwartet:**
- nach ≈ 30 s: Karte bei `<GW1>`: „Adressvergabe übernommen von `<GW2>`“,
  `<GW2>` „vergibt allein (partner-down)“; Mitteilung „Adressvergabe
  übernommen“ (Thema „Netzwerk“).
- Testgerät neu verbinden: Adresse von `<GW2>`:

```sh
# Linux
sudo dhclient -r <TEST-IF>; sudo dhclient -v <TEST-IF> 2>&1 | grep -i 'DHCPACK\|from'
```

- Die Adresse ist dieselbe wie vorher (die Lease stand beim standby).
- Keine Meldung „DHCP im Heimnetz ohne Server“.

**Melden:** Sekunden bis zur Übernahme, Adresse gleich ja/nein.

## Schritt 27: primary zurück – Abgleich

Ein **neues** Gerät (oder `<MAC-NEU>`) holt sich bei `<GW2>` eine Adresse, solange
`<GW1>` aus ist. Dann auf `<GW1>`: `docker compose start dhcp`.

**Erwartet:**
- `<GW1>`: `syncing` → `ready` → `hot-standby` (Karte), bis 60 s kurze Pause
  der Adressvergabe; Mitteilung „Partner wieder da“.
- Die Lease des neuen Geräts steht danach auch auf `<GW1>` (Befehl aus Schritt
  25).
- `<GW1>` antwortet wieder, `<GW2>` ist wieder „bereit“.

## Schritt 28: Störungen (nur Weg A/B)

1. **Steuerkanal blockiert:** auf `<GW2>` die Firewall-Regel für 8647
   entfernen. **Erwartet:** nach etwa 2 Minuten „Abgleich gestört“, die Karte
   zeigt „Beide Gateways vergeben Adressen“ bzw. `<GW2>` „vergibt allein“. Regel
   wieder an → „Abgleich wieder in Ordnung“.
2. **Uhrzeit:** auf `<GW2>` NTP aus und die Uhr um 2 Minuten verstellen.
   **Erwartet:** Selbsttest „Uhrzeit weicht ab“, Meldung „Abgleich gestört“
   (Uhrzeit), Kea beendet den Ausfallschutz (`terminated`). NTP wieder an,
   `docker compose restart dhcp` auf beiden.
3. **Beide aus** (`docker compose stop dhcp` auf beiden): nach 5 Minuten „DHCP im
   Heimnetz ohne Server“. Mit backup: nach 2 Minuten wird der Knopf „Backup jetzt
   einspringen lassen“ aktiv; nach dem Bestätigen vergibt der backup.

## Schritt 29: Ausfallschutz aus

Karte „DHCP“ › „Ausfallschutz ausschalten“. **Erwartet:** `<GW1>` vergibt allein
(neu gestartet, ohne Hook), `<GW2>` stoppt Kea; die Warnung „ein Gateway“ ist
wieder da. Danach Rückfall wie in Schritt 21, falls gewünscht.

## Teil 5: Haus-Failover (schwebende Router-Adresse)

Voraussetzung: Teil 3 (Adressvergabe durch GateControl läuft), die Notleitung
(Teil 1) auf jedem beteiligten Gateway, Schritt 12 (VRRP zwischen den
Gateways) erfolgreich. Am besten mit zwei Gateways `<GW1>`, `<GW2>` und einem
**Testgerät** (Handy oder Notebook), das nicht wichtig ist. Zusätzliche
Platzhalter:

| Platzhalter | Bedeutung | Beispiel (nur Beispiel!) |
|---|---|---|
| `<VIP>` | freie Router-Adresse im Heimnetz, außerhalb des DHCP-Bereichs | `198.51.100.10` |
| `<TEST>` | Adresse des Testgeräts (Reservierung) | `198.51.100.60` |

**Dauer:** etwa 30 Minuten (davon 10 mit gezogenem Festnetz). **Risiko:** nur
das Testgerät geht über die Router-Adresse; alle anderen Geräte bleiben beim
Heimrouter.

## Schritt 30: Selbsttest und Notleitung

Karte „Was dieses Gateway kann“ auf `<GW1>` und `<GW2>`: „Weiterleiten mit NAT“
und „Schwebende Router-Adresse“ grün, Notleitung eingeschaltet und „bereit“.
DNS-Filter im Reiter „Funktionen“ an.

**Melden:** Haken ja/nein, Backend (legacy | nf_tables).

## Schritt 31: Einrichten

Karte „Haus-Failover“ → „Einrichten …“: Router-Adresse `<VIP>` (oder
„Vorschlag übernehmen“), Hauptgateway `<GW1>`, Reserve `<GW2>`, nur das
Testgerät anhaken → „Speichern“ → alle Punkte unter „Vor dem Einschalten“ grün
→ „Einschalten“.

Probe auf beiden Gateways (im Container bzw. LXC):

```sh
ip -4 addr show dev <IF> | grep <VIP>          # genau EINES hat die Adresse
ls -l /run/gc-house/                           # keepalived.conf 0600, check.sh/notify.sh 0755
cat /run/gc-house/state                        # MASTER bzw. BACKUP
iptables -w -S GC_HOUSE_FWD                    # eine Zeile mit -s <TEST>/32 -j ACCEPT
iptables -w -t nat -S GC_HOUSE_NAT             # leer (normaler Betrieb)
ip -4 rule show | grep -c '730[89]'           # 0 (keine Regeln der Tabelle haus)
```

**Erwartet:** Karte „Hält die Adresse: `<GW1>`“, „Weg der Geräte: Festnetz“.
Das Kennwort steht in `keepalived.conf`, aber nirgends im Portal.

## Schritt 32: Testgerät übernimmt die Router-Adresse

Testgerät vom WLAN trennen und neu verbinden. Auf dem Gerät prüfen:

```sh
# Linux
ip route | grep default          # default via <VIP>
# macOS
route -n get default | grep gateway
```

DNS des Geräts = LAN-Adresse eines Gateways. Eine Seite im Browser öffnen.
`nslookup -type=AAAA <beliebige Domain> <Gateway-Adresse>` vom Testgerät:
**keine** AAAA-Antwort (nur IPv4).

**Melden:** Router = `<VIP>` ja/nein, Internet ja/nein, AAAA leer ja/nein.

## Schritt 33: Festnetz weg

Wie Schritt 6 der Notleitung: das Kabel zwischen Heimrouter und Anschluss
ziehen (nicht den Strom des Heimrouters). Uhr mitlaufen lassen.

**Erwartet:** nach etwa 35 s „Notleitung aktiv“, nach etwa 35–40 s Karte „über
LTE“, Meldung „Haus-Failover aktiv über LTE“. Testgerät: Seite lädt weiter
(eventuell einmal neu laden). Auf dem haltenden Gateway:

```sh
ip -4 rule show | grep 7309              # from <TEST> iif <IF> lookup 7310
ip -4 route show table 7310              # default via <ROUTER>
iptables -w -t nat -nvL GC_HOUSE_NAT     # MASQUERADE mit steigenden Zählern
```

Ein anderes (nicht ausgewähltes) Gerät hat **kein** Internet – erwartet.

**Melden:** Sekunden bis „über LTE“, Testgerät online ja/nein, Volumen der
Geräte in der Karte nach 5 Minuten.

## Schritt 34: Gateway weg (bei gezogenem Festnetz)

Auf `<GW1>` den Gateway-Container stoppen (`docker compose stop gateway`) –
oder bei einem Pi den Strom ziehen.

**Erwartet:** nach etwa 1 s (ordentlich beendet) bzw. 3–4 s (Strom weg) hält
`<GW2>` die Adresse, Meldung „Router-Adresse gewechselt zu `<GW2>`“. Das
Testgerät bleibt online (ein kurzer Aussetzer, laufende Verbindungen bauen sich
neu auf). Danach `<GW1>` wieder starten: es wird **Reserve** und nimmt die
Adresse nicht zurück.

**Melden:** Sekunden bis zur Übernahme, Pings verloren (`ping` vom Testgerät
auf eine Adresse im Internet), Meldung ja/nein.

## Schritt 35: Festnetz zurück

Kabel wieder stecken. **Erwartet:** nach 3 Minuten stabil „Notleitung aus“,
wenige Sekunden später Karte „Festnetz (Heimrouter)“, stille Meldung
„Haus-Failover wieder normal“ mit Dauer. Regeln der Tabelle haus und NAT-Zeilen
sind weg (Befehle aus Schritt 33 → leer).

## Schritt 36: Firewall und Störungen (nur mit Testnetz oder Zeit)

1. **VRRP blockiert:** auf `<GW2>` Protokoll 112 von `<GW1>` sperren.
   **Erwartet:** nach wenigen Sekunden halten beide die Adresse, die Karte zeigt
   „Zwei Gateways halten die Router-Adresse“. Sperre aufheben → eines gibt ab.
2. **Topf „Geräte“:** Tagesgrenze auf 1 MB stellen, Festnetz ziehen, auf dem
   Testgerät ein Video starten. **Erwartet:** Meldung 80 %, dann „verbraucht“,
   das Testgerät ist über LTE gesperrt, Gateways und Alarme laufen weiter.
   Grenze zurück → Sperre weg.

## Schritt 37: Rückfall

Karte → „Haus-Failover ausschalten“. **Erwartet:** Karte „Rückfall läuft: 0 von
1 Geräten“, `<VIP>` bleibt auf einem Gateway. Testgerät neu verbinden: Router =
Heimrouter, die Karte zählt „1 von 1“, spätestens nach einer Minute ist das
Haus-Failover aus. Auf beiden Gateways:

```sh
ip -4 addr show dev <IF> | grep -c <VIP>     # 0
ls /run/gc-house/ 2>/dev/null                # keine keepalived.conf mehr
iptables -w -S | grep -c GC_HOUSE            # 0
iptables -w -t nat -S | grep -c GC_HOUSE     # 0
ip -4 rule show | grep -c '730[89]'          # 0
```

**Melden:** alles weg ja/nein.

## Teil 6: Lastverteilung mit zwei Router-Adressen

Voraussetzung: Teil 5 ist erfolgreich (Haus-Failover läuft mit `<GW1>` als
Hauptgateway und `<GW2>` als Reserve), auf beiden eine Gateway-Version mit
Lastverteilung (Karte „Was dieses Gateway kann“ zeigt sie nicht eigens – die
Karte „Haus-Failover“ bietet den Schalter an). Dazu **zwei Testgeräte**.
Zusätzliche Platzhalter:

| Platzhalter | Bedeutung | Beispiel (nur Beispiel!) |
|---|---|---|
| `<VIPB>` | zweite freie Router-Adresse, außerhalb des DHCP-Bereichs | `198.51.100.11` |
| `<TEST2>` | Adresse des zweiten Testgeräts (Reservierung) | `198.51.100.61` |

**Dauer:** etwa 30 Minuten (davon 5 mit gezogenem Festnetz). **Risiko:** nur
die beiden Testgeräte sind betroffen.

## Schritt 38: Einrichten

Karte „Haus-Failover“ → „Einstellungen ändern“: `<TEST2>` zusätzlich anhaken →
„Speichern“. Abschnitt „Lastverteilung (zwei Router-Adressen)“: Adresse B
`<VIPB>` (oder „Vorschlag übernehmen“) → „Adresse B speichern“ → drei Haken
grün → Schalter einschalten → bestätigen.

Probe auf beiden Gateways:

```sh
ip -4 addr show dev <IF> | grep -E '<VIP>|<VIPB>'   # GW1 nur <VIP>, GW2 nur <VIPB>
grep -c vrrp_instance /run/gc-house/keepalived.conf  # 2
grep -E 'priority|preempt' /run/gc-house/keepalived.conf
                                                      # GW1: 150 / 100, GW2: 100 / 150; preempt_delay 60, kein nopreempt
cat /run/gc-house/state /run/gc-house/state.b         # GW1: MASTER / BACKUP, GW2: BACKUP / MASTER
iptables -w -S GC_HOUSE_FWD                           # beide Testgeräte, auf beiden Gateways
```

**Erwartet:** Karte „Hält Adresse A: `<GW1>`“, „Hält Adresse B: `<GW2>`“,
Abzeichen „verteilt“. In der Tabelle „Verteilung der Geräte“ steht ein
Testgerät auf A, das andere auf B (sonst eines umstellen und „Verteilung
speichern“).

**Melden:** Adressen richtig verteilt ja/nein, Prioritäten gekreuzt ja/nein.

## Schritt 39: Testgeräte übernehmen ihre Adresse

Beide Testgeräte vom WLAN trennen und neu verbinden. Auf jedem Gerät:

```sh
# Linux
ip route | grep default          # das eine: via <VIP>, das andere: via <VIPB>
# macOS
route -n get default | grep gateway
```

Eine Seite im Browser öffnen. Auf beiden Gateways steigen die Zähler der
Weiterleitung nur für „ihr“ Gerät:

```sh
iptables -w -nvL GC_HOUSE_FWD
```

**Melden:** Router richtig ja/nein, Internet auf beiden ja/nein.

## Schritt 40: Festnetz weg

Kabel zwischen Heimrouter und Anschluss ziehen. **Erwartet:** nach etwa 35–40 s
Karte „über LTE“, **eine** Meldung „Haus-Failover aktiv über LTE“. Beide
Testgeräte laden Seiten weiter. Auf **beiden** Gateways:

```sh
iptables -w -t nat -nvL GC_HOUSE_NAT     # MASQUERADE mit steigenden Zählern – zwei NAT-Wege
ip -4 route show table 7310              # default via <ROUTER>
```

**Melden:** Sekunden bis „über LTE“, beide online ja/nein, NAT auf beiden ja/nein.

## Schritt 41: ein Gateway weg (bei gezogenem Festnetz)

Auf `<GW2>` den Gateway-Container stoppen (`docker compose stop gateway`) oder
beim Pi den Strom ziehen. `ping` vom Testgerät an Adresse B auf eine Adresse
im Internet mitlaufen lassen.

**Erwartet:** nach etwa 1 s (ordentlich beendet) bzw. 3–4 s (Strom weg) hält
`<GW1>` **beide** Adressen, Meldung „Adresse B übernommen von `<GW1>`“, Abzeichen
„ein Gateway hält beide“. Das Testgerät an A merkt nichts, das an B hat einen
kurzen Aussetzer.

```sh
ip -4 addr show dev <IF> | grep -E '<VIP>|<VIPB>'   # auf GW1: beide
```

**Melden:** Sekunden bis zur Übernahme, Pings verloren, Meldung ja/nein.

## Schritt 42: Gateway zurück

`<GW2>` wieder starten. Uhr mitlaufen lassen.

**Erwartet:** etwa eine Minute nach dem Start holt `<GW2>` Adresse B zurück,
`<GW1>` hält nur noch A, Meldung „Adresse B wieder bei `<GW2>`“, Abzeichen
„verteilt“. Das Testgerät an B hat beim Zurückholen einen kurzen Aussetzer
(über LTE bauen sich seine Verbindungen einmal neu auf).

```sh
ip -4 route show table 7310              # auf GW2 wieder: default via <ROUTER> (nach dem Neustart neu gesetzt)
```

**Melden:** Sekunden bis zum Zurückholen, Meldung ja/nein, Testgerät an B
wieder online ja/nein.

## Schritt 43: Festnetz zurück

Kabel wieder stecken. **Erwartet:** nach 3 Minuten stabil „Notleitung aus“,
„Haus-Failover wieder normal“ kommt erst, wenn **beide** Gateways wieder über
den Heimrouter gehen (eine stille Meldung). NAT-Zeilen und Tabelle 7310 auf
beiden leer.

## Schritt 44: gemeinsamer Topf (nur mit Zeit)

Tagesgrenze auf 2 MB stellen, Festnetz ziehen, auf **beiden** Testgeräten je
ein Video starten. **Erwartet:** Meldung 80 %, dann „verbraucht“ mit dem
Zusatz „Der Topf gilt gemeinsam für beide Router-Adressen“ – obwohl jedes
Gateway für sich weniger als 2 MB gezählt hat. Beide Testgeräte sind über LTE
gesperrt, Gateways und Alarme laufen. Grenze zurück → Sperre weg (spätestens
nach einer Minute).

**Melden:** Sperre bei der Summe ja/nein, Meldung einmal ja/nein.

## Schritt 45: Rückfall „Lastverteilung aus“

Schalter ausschalten → Dialog „Lastverteilung ausschalten“ bestätigen.
**Erwartet:** Karte „Rückfall der Lastverteilung läuft: 0 von 1 Geräten an
Adresse B …“, `<VIPB>` bleibt auf `<GW2>`. Testgerät an B neu verbinden: Router
= `<VIP>`, die Karte zählt „1 von 1“, spätestens nach einer Minute ist die
Lastverteilung aus. Danach:

```sh
ip -4 addr show dev <IF> | grep -c <VIPB>            # 0 auf beiden
grep -c vrrp_instance /run/gc-house/keepalived.conf  # 1
grep -c nopreempt /run/gc-house/keepalived.conf      # 1 (wieder wie Teil 5)
ls /run/gc-house/state.b 2>/dev/null                 # weg
```

`<VIP>` war die ganze Zeit auf `<GW1>` (kein Aussetzer am Testgerät an A).

**Melden:** Fortschritt ja/nein, B weg ja/nein, A ohne Aussetzer ja/nein.

## Rückmeldung (Vorlage)

Bitte ohne echte Adressen zurückmelden – die Platzhalter reichen.

```text
Plattform:              Synology DSM 7.x / Proxmox LXC / Proxmox VM / …
Modell / Host:          (z. B. NAS-Modell, CPU-Familie)
Open vSwitch:           ja / nein
Kernel:                 …
ip / iptables:          … / … (legacy | nf_tables)
Schnittstelle <IF>:     …
Schritt 2 RULE/TABLE:   ok / Fehler: …
Schritt 3 ADDR / Ping:  ok / Fehler: … ; Antworten: …/3
Schritt 4 Abfrage:      Statuscode … in … s / Fehler: …
Schritt 5 Zähler:       ok, … Bytes / Fehler: …
Schritt 6 Firewall:     wie ohne / blockiert durch: …
Schritt 7 aufgeräumt:   ja (0) / nein
Schritt 8 Selbsttest:   Haken / Grund: … ; Zähler: …
Schritt 9 NAT:          ip_forward 0/1 ; nat geladen ja/nein ; FORWARD policy … ; NAT_OK / NFT_OK / Fehler: …
Schritt 10 Adresse:     CapEff … ; keepalived … ; Flags … ; VIPADDR_OK / Fehler: …
Schritt 11 Port 67/68:  PORT67_FREE/BUSY (Dienst: …) ; PORT68_FREE/BUSY
Schritt 12 VRRP:        einer hält die Adresse ja/nein ; Pings verloren … ; mit Firewall: wie ohne / blockiert durch: …
Schritt 13 Selbsttest:  Ersatzleitung … ; Weiterleiten … ; Router-Adresse … ; DHCP … ; Wer vergibt: … ; Reste 0/0/0/0
Teil 3 Weg:             A Testnetz / B VLAN / C Testgerät im Heimnetz
Schritt 14 Adresse:     Flags … (dynamic ja/nein, valid_lft …) ; PORT68_… ; Portal: …
Schritt 15 Dienst dhcp: läuft/healthy ja/nein ; Rechte … ; Kea …
Schritt 16 Vorschläge:  … Geräte, … angehakt, … Gäste, … wechselnde MAC ; Fehler: …
Schritt 17 Gegenprobe:  Heimrouter gesehen ja/nein ; PORT67_FREE ja/nein
Schritt 18 Übernahme:   wartet ohne Alarm ja/nein ; DHCP läuft nach … s
Schritt 19 Testgerät:   reserviert ja/nein ; Router/DNS ok ja/nein ; Lease …
Schritt 20 Ausfälle:    fremder Server: Alarm/Blockade ja/nein ; Update ohne Pause ja/nein ; Neustart ok ja/nein ; Gateway aus: Meldung ja/nein
Schritt 21 Rückfall:    PORT67_FREE ja/nein ; Gerät wieder vom Heimrouter ja/nein
Schritt 22 Uhr/Port:    Abweichung … s ; CONNECT_OK ja/nein (Firewall an: …)
Schritt 23 Selbsttest:  DHCP-Ausfallschutz Haken ja/nein ; Hook-Dateien da ja/nein
Schritt 24 Einschalten: aktiv nach … s ; Zeitabweichung … ; Rechte 0600 ja/nein ; curl ohne Zertifikat abgelehnt ja/nein
Schritt 25 Leases:      auf beiden gleich ja/nein
Schritt 26 primary aus: Übernahme nach … s ; Adresse gleich ja/nein ; Meldung ja/nein
Schritt 27 zurück:      Abgleich ja/nein ; neue Lease auch auf GW1 ja/nein ; Meldung „Partner wieder da“ ja/nein
Schritt 28 Störungen:   Kanal: Meldung nach … ; Uhrzeit: Meldung/terminated ja/nein ; beide aus: Meldung ja/nein
Schritt 29 aus:         GW1 allein ja/nein ; Warnung zurück ja/nein
Schritt 30 Selbsttest:  Weiterleiten/Router-Adresse Haken ja/nein ; Backend … ; Notleitung bereit ja/nein
Schritt 31 Einrichten:  genau einer hält <VIP> ja/nein ; Rechte 0600 ja/nein ; Kennwort im Portal sichtbar ja/nein
Schritt 32 Testgerät:   Router = <VIP> ja/nein ; Internet ja/nein ; AAAA leer ja/nein
Schritt 33 Festnetz:    über LTE nach … s ; Testgerät online ja/nein ; Meldung ja/nein ; Volumen …
Schritt 34 Gateway weg: Übernahme nach … s ; Pings verloren … ; Meldung ja/nein ; GW1 zurück als Reserve ja/nein
Schritt 35 zurück:      normal nach … ; Regeln/NAT weg ja/nein ; Meldung ja/nein
Schritt 36 Störungen:   zwei Halter angezeigt ja/nein ; Topf: Sperre nur Geräte ja/nein
Schritt 37 Rückfall:    Fortschritt ja/nein ; alles weg ja/nein
Schritt 38 Lastvert.:   A/B verteilt ja/nein ; Prioritäten gekreuzt ja/nein
Schritt 39 Testgeräte:  Router richtig ja/nein ; Internet beide ja/nein
Schritt 40 Festnetz:    über LTE nach … s ; NAT auf beiden ja/nein
Schritt 41 GW2 weg:     beide auf GW1 nach … s ; Pings verloren … ; Meldung ja/nein
Schritt 42 GW2 zurück:  B zurück nach … s ; Meldung ja/nein ; Testgerät B online ja/nein
Schritt 43 zurück:      „wieder normal“ erst nach beiden ja/nein
Schritt 44 Topf:        Sperre bei der Summe ja/nein
Schritt 45 Rückfall:    B weg ja/nein ; A ohne Aussetzer ja/nein
Besonderheiten:         …
```
