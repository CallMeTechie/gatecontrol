# Updates und Downloads über ACTIV.8

Seit 1.335 kommen alle Updates und Downloads, die der GateControl-Server prüft
oder weiterreicht, über **ACTIV.8**, den Auslieferungsdienst des Herstellers.
Es ist die **einzige Quelle**: Der Server fragt weder die GitHub-API noch
`raw.githubusercontent.com`, und es gibt keinen Rückfall auf GitHub.
Code: `src/services/delivery.js`.

## Was woher kommt

| Was | Produkt bei ACTIV.8 | Genutzt von |
|---|---|---|
| Neueste Server-Version (Dashboard-Karte „Updates“) | `gatecontrol` | `services/releaseWatch.js` |
| Windows Pro / Community (Prüfung, Installer, signiertes Manifest + `.sig`) | `gatecontrol-client-pro`, `GateControl-Community-Client` | `routes/api/client/update.js` |
| GateControl TV (Prüfung, APK, sha256) | `gatecontrol-android` | `routes/api/client/update.js` |
| Android-Handy-App: nur die neueste Version (Verteilung über Google Play, nie eine APK) | `gatecontrol-android` | `routes/api/client/update.js` |
| Gateway-Version, Raspberry-Pi-Image | `gatecontrol-gateway` | `services/gatewayRelease.js` |
| Imager-Liste, `install-pve.sh` (Assistent, nur kopierbar) | `gatecontrol-gateway` | `routes/api/gateways.js` `/setup-info` |
| `update.sh` (Einstellungen → Updates, nur kopierbar) | `gatecontrol` | `templates/aurora/pages/settings.njk` |
| Plugin-Katalog und Pakete | `gatecontrol-plugins` | `services/plugins/catalog.js` |
| Installer im Heim-Cache der Gateways | wie die Apps | `services/homeCache.js` |

Docker-Images kommen weiter aus ihrer bisherigen Registry; daran ändert sich
hier nichts.

**Ausnahme vorerst:** Die Versionsliste der Gateways („Mehr“ → „Versionen“,
`services/gatewayReleaseNotes.js`) kommt weiter aus den GitHub-Releases des
öffentlichen Gateway-Repos (ohne Token), weil ACTIV.8 nur die Notizen der
neuesten Version liefert. Sie ist reine Anzeige, kein Update- oder Download-Weg.

## Schema

Basis: `GC_RELEASES_URL`, Standard `https://dl.activ8.dev/callmetechie`. Die
Produktnamen lassen sich mit `GC_RELEASES_PRODUCT_COMMUNITY`, `…_PRO`,
`…_ANDROID`, `…_SERVER` und `…_GATEWAY` ändern (Standard wie in der Tabelle).
`GC_RELEASES_URL=off` bedeutete bis 1.334.2 „nur GitHub“; da es keinen
GitHub-Weg mehr gibt, gilt dann der Standard (ein Hinweis im Protokoll).

| Zweck | Adresse |
|---|---|
| neueste Version eines Kanals | `<Basis>/<produkt>/stable/latest.json`, `…/beta/latest.json` (beta = die neueste überhaupt, auch eine neuere stabile) |
| eine Datei | `<Basis>/<produkt>/<version>/<dateiname>` – GateControl baut Links immer **nach Namen** (ein Plattform-Link wie `…/linux` kann mehrdeutig sein) |
| die neueste Fassung einer Datei | `<Basis>/<produkt>/latest/<dateiname>` (z. B. `update.sh`, `install-pve.sh`, `gatecontrol-rpi-imager.json`) |
| Plugin-Katalog | `<Basis>/gatecontrol-plugins/catalog.json`, Pakete `…/gatecontrol-plugins/files/<paket>` |

`latest.json` nennt `version`, `status`, `released_at`, `notes` und `files[]`
mit `name`, `size`, `checksum` (`sha256:<hex>` aus der `<datei>.sha256` des
Releases, sonst `null`) und `public`. Eine Datei antwortet mit einer
Weiterleitung (302) zum Speicher des Releases, dazu `X-Activ8-SHA256`.

## Verhalten

- **Abfragen:** nur https, keine Zugangsdaten, höchstens 5 Weiterleitungen und
  nur zu den Hosts der Basis und zum Release-Speicher, auf den ACTIV.8
  weiterleitet. `latest.json` höchstens 1 MB in 8 s.
- **Caching:** App-Prüfungen 2 Minuten je Produkt und Kanal (mit ETag), die
  Dashboard-Karte stündlich (nach einem Fehler 30 s, verdoppelt bis 30 min),
  Gateway-Version stündlich, Plugin-Katalog
  15 Minuten. Fällt die Quelle aus, gilt der letzte bekannte Stand.
- **Spiegel:** `GC_RELEASES_URL` darf eine Komma-Liste sein. Der nächste
  Eintrag wird nur bei Netzfehler, Zeitüberschreitung oder 5xx gefragt, nie
  bei 404 oder 401.
- **Prüfsummen:** Die Update-Prüfung nennt den Apps `sha256` aus
  `latest.json`. Der Heim-Cache lädt jeden Installer einmal und verwirft ihn,
  wenn Größe, `checksum` aus `latest.json` oder `X-Activ8-SHA256` nicht passen.
  Plugin-Pakete prüft der Server gegen die sha256 des Katalogs und danach ihre
  Signatur – wie bisher. Die Signaturprüfungen der Apps (Windows-Manifest,
  APK-Zertifikat) bleiben unverändert in den Apps.
- **Android-Handy-App:** Sie wird ausschließlich über Google Play verteilt.
  Der Server liest ihre neueste Version weiter aus `latest.json` (Dashboard,
  Update-Prüfung), bietet aber nie eine APK an: Die Prüfung antwortet
  `available: false, reason: 'store', store: 'google_play'` mit
  `updateViaStore` (neuere Version da) und `version`. `available` bleibt
  absichtlich `false`, damit eine App, die Updates selbst lädt, keinen
  Download versucht (und keinen Fehler zeigt); die Play-Fassung fragt diesen
  Weg ohnehin nicht, sie nutzt Plays eigenes Update. `/download` antwortet für
  das Handy 404 mit `reason: 'store'`, der Heim-Cache hält keine Handy-APK.
- **Nicht öffentliche Dateien:** Steht eine Datei in `latest.json` mit
  `public: false`, bietet der Server sie nicht an (sie würde mit 401
  antworten): die App bekommt `available: false, reason: 'not_public'`, der
  Heim-Cache lädt sie nicht, ein Windows-Manifest fehlt dann in der Antwort.
- **Fehler:** Die Oberfläche sagt „Update-Quelle nicht erreichbar“ (ohne
  Adresse). Die App-Prüfung antwortet `available: false` mit
  `reason: 'source_unreachable'` bzw. `'not_published'` (für das Produkt ist
  noch nichts veröffentlicht, 404). Ältere Apps ignorieren das Feld.
- **`/api/v1/client/update/download`** leitet nur noch auf den Link der
  Update-Quelle weiter (früher Proxy für private GitHub-Repos); ältere
  Antworten, die diesen Weg nennen, funktionieren weiter.

## Oberfläche ohne Adressen

Die Seiten zeigen keine Server-Adressen. Befehle und Links, die zwangsläufig
eine Adresse enthalten (`update.sh` holen, `install-pve.sh`, Imager-Liste,
`install-pve.sh update` für Proxmox-Gateways mit Node.js < 22), gibt es nur
über einen Knopf „Befehl kopieren“ bzw. „Adresse kopieren“: Zwischenablage mit
Bestätigung „Kopiert“, sonst ein verstecktes Textfeld, sonst das
Eingabefeld des Browsers mit dem markierten Text zum Kopieren von Hand. Die
Katalog-Herkunft heißt „Offizieller Katalog“ oder „Eigener Katalog“, ohne Host.

## Veraltete Variablen

`GC_CLIENT_GITHUB_TOKEN`, `GC_CLIENT_REPO_COMMUNITY`, `GC_CLIENT_REPO_PRO`,
`GC_CLIENT_REPO_ANDROID` und `GC_SERVER_REPO` werden nicht mehr gelesen. Ist
`GC_CLIENT_GITHUB_TOKEN` noch gesetzt, steht beim Start einmal ein Hinweis im
Protokoll; der Server läuft normal weiter. Die Variablen können aus der
`.env` entfernt werden.

## Ältere Installationen

Server vor 1.335 fragen weiter direkt bei GitHub (Releases, Katalog). Daran
ändert diese Version nichts: Die GitHub-Releases bleiben bestehen, ACTIV.8
liest sie und leitet Downloads dorthin weiter.
