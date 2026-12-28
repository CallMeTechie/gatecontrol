# Zwei-Faktor-Anmeldung für die Management-Oberfläche

Status: umgesetzt (Branch `feat/security`, Release 1.123.0). Verbindliche
Schnittstelle. Route-Auth hat bereits TOTP (`otpauth`, QR über
`/js/vendor/qrcode.min.js`); die Bausteine werden wiederverwendet, nicht kopiert.

## Modell

- `users.totp_secret_enc TEXT` (verschlüsselt wie andere Geheimnisse, `GC_ENCRYPTION_KEY`),
  `users.totp_enabled INTEGER NOT NULL DEFAULT 0`, `users.totp_confirmed_at TEXT`,
  `users.recovery_codes TEXT` (JSON-Array von Hashes, argon2 wie Passwörter; 10 Codes,
  je einmal verwendbar).
- Einstellung `security.require_2fa` (`'true'`/`'false'`, Standard `'false'`):
  erzwingt 2FA für alle Admin-Konten; ein Admin ohne 2FA wird nach dem Login zur
  Einrichtung geführt und kann sonst nichts anderes aufrufen.
- Migration v73 `admin_2fa` (nur SQL).

## Ablauf

1. `POST /login` prüft Passwort. Bei `totp_enabled`: **kein** `req.session.userId`,
   stattdessen `req.session.pending2fa = { userId, at }` (gültig 5 Minuten),
   Redirect `/login/2fa`.
2. `GET /login/2fa` rendert die Code-Seite (Themes: gleiche Optik wie `/login`);
   `POST /login/2fa` mit `code` (6 Ziffern, Fenster ±1 Schritt) **oder**
   `recovery_code`. Erfolg: `pending2fa` löschen, Session wie nach normalem Login
   (Regenerieren der Session-ID wie heute beim Login), Redirect auf das
   ursprüngliche Ziel. Fehler: Fehlversuche über den vorhandenen
   `lockout`-Service (`lockout.recordFailedAttempt('admin_2fa:<userId>', ...)`,
   Sperre wie beim Login), Rate-Limit `loginLimiter`.
3. Verwendete TOTP-Codes werden 90 s gemerkt (Replay-Schutz, wie
   `route_auth_totp_used`): Tabelle `admin_totp_used(user_id, code, used_at)`.
4. `requireAuth` bleibt unverändert: ohne `userId` keine API/Seite; die Seite
   `/login/2fa` und `POST /login/2fa` sind die einzigen Ausnahmen (nur mit
   gültigem `pending2fa`).
5. Desktop-Client, Gateway und API-Tokens sind nicht betroffen (eigene Auth).

## Einrichten (Profil)

- `POST /api/v1/profile/2fa/setup` (**mit Bestätigung**, siehe „Bestätigung vor
  Änderungen“) → erzeugt Geheimnis (noch nicht aktiv),
  liefert `{ secret, otpauth_url }`; die Seite zeichnet den QR-Code clientseitig.
- `POST /api/v1/profile/2fa/confirm { code }` → aktiviert (nur in der Sitzung, die
  die Einrichtung begonnen hat, 30 Minuten), liefert einmalig die
  `recovery_codes` (Klartext, danach nur Hashes).
- `POST /api/v1/profile/2fa/recovery-codes` (mit Bestätigung) → neue Codes.
- `POST /api/v1/profile/2fa/disable { password, code }` → deaktiviert; `code` ist der
  App-Code oder ein Wiederherstellungscode; ein Konto ohne Passwort schickt nur den Code
  (verweigert 409 `TWO_FA_REQUIRED`, wenn `security.require_2fa` aktiv ist).
- Alle vier verlangen eine volle Session und CSRF; `setup`/`confirm` sind über
  `loginLimiter`-ähnliches Limit geschützt.
- Benutzerverwaltung: Admins sehen je Benutzer „2FA aktiv“; ein Admin kann bei
  einem anderen Benutzer 2FA **zurücksetzen** (`DELETE /api/v1/users/:id/2fa`,
  Aktivitätslog `user_2fa_reset`), damit sich niemand aussperrt.
- Einstellungen → Sicherheit: Schalter „2FA für alle Admins verlangen“
  (`PUT /api/v1/settings/security { require_2fa }`), Warnung, wenn der
  aktuelle Admin selbst noch kein 2FA hat.

## Bestätigung vor Änderungen („Bist du es?“)

`src/services/reauth.js`, `src/middleware/confirmIdentity.js`, `public/js/account-confirm.js`.
Eine offene Sitzung allein ändert keine Anmeldung. Gefragt wird bei: 2FA einrichten,
abschalten, neue Wiederherstellungscodes, Passkey anlegen und löschen, eigene
E-Mail-Adresse; in der Benutzerverwaltung bei neuem Administrator, Rolle, Passwort,
Einladung, E-Mail-Adresse, Wiedereinschalten eines Administrators, Zurücksetzen von 2FA
und Passkeys; außerdem beim Einspielen und Herunterladen einer Sicherung, bei der Passphrase für
externe Sicherungen, bei der Verzeichnisanbindung
(anlegen, ändern, Konto zusammenführen) und bei API-Token mit Vollzugriff. Die Passwortänderung
verlangt wie bisher das aktuelle Passwort.

- Ohne Bestätigung: 403 `REAUTH_REQUIRED { methods, level? }`. Die Oberfläche fragt dann
  (`POST /api/v1/profile/confirm/begin { for: { method, path }, level? }` → `{ id, methods, passkeyOptions? }`,
  `POST …/confirm/finish { id, password | code | passkey }` → `{ token }`) und schickt
  dieselbe Anfrage mit `X-GC-Confirm: <token>` noch einmal. Der Token gilt für genau
  diese Anfrage (Methode und Pfad), einmal, 2 Minuten (Downloads: `GET` mit diesem Header, nie in der Adresse), nur in derselben Browser-Sitzung. In einem Schritt geht es mit
  `confirm: { password | code }` im Body.
- Es zählt das Passwort (auch das des Verzeichnisses bei AD/LDAP), ein Passkey oder
  ein 2FA-Code. 5 Fehlversuche in 10 Minuten sperren die Sitzung, 20 das Konto
  (429 `REAUTH_LOCKED`), gemeinsam mit der Bestätigung der SSH-Fernwartung.
- **Stufen** (`accountMethods`): Eigenes Konto: jeder Weg. `strong` (neue
  Wiederherstellungscodes, Sicherung herunterladen, Passphrase der externen Sicherung): gibt es einen zählenden Faktor, nur mit ihm. `admin`
  (alles, was einen Administrator verschaffen kann: Benutzerverwaltung außer
  Einladung und E-Mail-Adresse, Sicherung, Verzeichnis, Vollzugriff): wie `strong`,
  und nicht mit dem Passwort allein, solange die Wartezeit unten läuft.
- **Wartezeit:** Ein Passkey oder eine 2FA zählt in Bestätigungen erst 24 Stunden nach
  dem Einrichten (`FACTOR_WAIT_MS`); bis dahin zählt der ältere Faktor bzw. das
  Passwort. Die Anmeldung geht damit sofort.
- **Letzten Faktor selbst entfernt** (`users.factor_removed_at`, Migration 180): War es
  der letzte, der zählte, genügt das Passwort allein für SSH und Stufe `admin` erst
  24 Stunden später (`methods.held`, 403 `FACTOR_REMOVED`). Anmeldung und eigenes
  Konto gehen weiter. Setzt ein **anderer** Administrator zurück, zählt das Passwort sofort.
- **Niemand wird ausgesperrt:** Ein Konto ohne Passwort und ohne zählenden Faktor
  (Anmeldung mit Microsoft) meldet sich neu an und hat dann 5 Minuten
  (sonst 403 `SIGNIN_REQUIRED`). Ist die App weg, schaltet Passwort +
  Wiederherstellungscode die 2FA ab. Nach dem Zurücksetzen durch einen
  Administrator zählt sofort wieder das Passwort.
- Ohne Bestätigung bleibt die E-Mail-Adresse in den Apps (Geräte-Token) und in einer
  Portal-Sitzung ohne Konto-Anmeldung: sie ist dort keine Anmeldung.
- Jede Änderung steht im Aktivitätslog und in der Benachrichtigungszeile
  `login_factor` (Administratoren); ein Mitglied bekommt zusätzlich eine eigene
  Mitteilung (`src/services/loginFactors.js`). Fehlversuche: `security_confirm_failed`.

## Oberfläche

- Profilseite: Karte „Zwei-Faktor-Anmeldung“: Status, „Einrichten“ (QR +
  Geheimnis + Code-Eingabe), Recovery-Codes (Anzeige einmalig, Kopieren,
  Download als Text), „Neu erzeugen“, „Deaktivieren“ (Passwort + Code).
- Login-2FA-Seite: Code-Feld (autofocus, `inputmode="numeric"`), Link
  „Wiederherstellungscode verwenden“, Fehlertexte, verbleibende Zeit.
- Sprachschlüssel `two_fa.*` (Block am Ende von `de.json`/`en.json`).

## Tests

Migration; Setup→Confirm→Login mit Code (gültig, ungültig, Replay, Fenster);
Recovery-Code einmalig; Sperre nach Fehlversuchen; `pending2fa` läuft ab; ohne
2FA-Abschluss keine API (`401`); `require_2fa` leitet zur Einrichtung; Reset
durch Admin; Deaktivieren verweigert bei Pflicht. Template-Render der neuen
Seiten in allen Themes; Browser-Szenario (Einrichten, Logout, Login mit Code,
Recovery-Code).
