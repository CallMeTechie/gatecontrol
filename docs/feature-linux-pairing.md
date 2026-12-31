# Rechner verbinden: a Linux computer shows a code

The setup code of „Linux-Gerät mit Agent“ is made in GateControl and has to get to the computer. Here it is the other way round: the
computer shows eight characters, an administrator types them in GateControl, looks what it is and confirms. Nothing has to be carried
to the computer. The computer's part is the set-up page and the console of `gatecontrol-linux-agent` (`gatecontrol-agent setup`).

`src/services/linuxPairing.js` · `src/routes/api/client/linuxPair.js` (the computer) · `src/routes/api/linuxPairing.js` (the
administrator) · page `/rechner-verbinden` (`linux-pair.njk`, `public/js/linux-pair.js`)

## Steps

1. `POST /api/v1/client/linux-pair/start` (public): `{ name, account, tmux, desktop, system?, newAccount?, admin? }` →
   `{ pairingId, pollSecret, code, expiresAt, interval, link }`. What was chosen on the computer is fixed from here on. `link` is for
   the QR code and only opens the page; neither the id nor the code is in it.
2. The administrator types the code: `POST /api/v1/linux-pairing/look`. The page shows the same code once more and what the computer
   says about itself, headed as such.
3. `POST /api/v1/linux-pairing/<id>/approve` or `/<id>/decline`. The id is in the address, because the confirmation („Bist du es?“) counts
   for one address: for this computer and no other. The dialog names it.
4. `POST /api/v1/client/linux-pair/poll` with the poll secret: `pending`, `declined`, or exactly once `approved` with a setup code
   (`services/remote/enrollment.issue`, an ordinary code for this administrator) and `order`: `name`, `account`, `tmux`, `desktop` as they
   were shown. The agent redeems the code and does what `order` says, not what a page on the computer says.

## Rules

* Eight characters, 10 minutes, once. 5 wrong codes end a request, 10 lock the account's confirmations for 15 minutes. Only hashes, only in
  memory: a restart ends every open request. At most 10 open requests per address (IPv6: per /64, and 30 per /48) and 2000 altogether; when
  it is full, the oldest one of whoever has the most goes, so nobody can lock the others out.
* What was approved can be fetched for at least 5 more minutes. When the licence got full in between, the computer is told and can ask
  again as long.
* Only administrators, only with a browser session, only for themselves. An API token is refused, and so is the access for Claude Code
  ([feature-mcp.md](feature-mcp.md) „Gesperrt“).
* **Always freshly confirmed** (passkey, else 2FA code, else password). Not only for an account with administrator rights: whether it
  has them says the computer, and one that somebody foists on you can lie. One exception, as everywhere (`middleware/confirmIdentity.js`):
  an account that has nothing to confirm with (company sign-in, no password, no factor) passes without a question within 5 minutes of
  its sign-in, later it has to sign in again.
* The page shows the address the computer reports from, since when, and whether it is the internet connection of the device it is
  confirmed on. Another one stands there in red. Often it cannot be told: through the VPN, over the home network, behind a proxy of
  your own, IPv4 here and IPv6 there. Then a yellow note asks whether the computer is in front of you. The same connection is no proof
  either (mobile networks, hotels, companies share addresses).
* The setup code is bound to the computer that redeems it (where machine binding is switched on), and the device gets the name that
  was confirmed. In the VPN it has only plain letters („Jörgs Büro-PC“ → `Joergs_Buero-PC`; nothing readable left: its host name, else
  `device`); the name itself stays in the access and the description. The same holds for codes of „Fernzugriff“.
* What the computer sends is text of letters, digits and a few signs; names that look empty or carry quotes are refused. Never markup. `root` and `gatecontrol` are refused.
* No place in the licence: said before the confirmation, the request stays open.
* Activity log: `linux_pair_approved`, `_declined`, `_completed`, `_failed`, `_locked`. Never the code, the id or the secret in full.

## „Without a code“

Whether permitted people connect without a code of the computer is chosen on the page (default: on, as in the dialog of „Fernzugriff“).
It is noted with the plugin like a step of the assistant (hook `assistantAction`, `linux_device`, `begin`): the plugin gets the ticket,
never the code. When the plugin does not run or refuses, the computer is connected all the same and every connection needs a code; `open`
in the answer of the poll says which.

## The way there

The QR code of the computer, and the field „Ein Rechner zeigt dir einen Code?“ of the plugin „Fernzugriff“
(`window.GC.openLinuxPairing()`, admin frames with `permissions.remote`). It only opens the page: a plugin neither gets to see a code nor
can it fill one in.
