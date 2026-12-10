# Testprotokoll Notleitung: Synology DSM und Proxmox

Mit diesem Protokoll prüfst du **vorab**, ob deine Plattform die Notleitung
kann – bevor du sie im Portal einschaltest. Es gehört zum Entwurf
„Plattform-Tests vor dem Bau“ und ergänzt den Selbsttest des Gateways
(Reiter „Notleitung“ → „Was dieses Gateway kann“).

Technik: [feature-uplink-failover.md](feature-uplink-failover.md). Handbuch:
[Kapitel 8](handbuch/08-notleitung.md).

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
Gateway → Reiter **„Notleitung“** → „Was dieses Gateway kann“.

**Melden:** steht „Ersatzleitung für den eigenen Tunnel“ mit Haken? Falls nein:
der angezeigte Grund. Und „Datenzähler: …“ (ganzer Verkehr oder nur Tunnel).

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
Besonderheiten:         …
```
