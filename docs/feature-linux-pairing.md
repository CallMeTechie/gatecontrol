# Rechner verbinden: a Linux computer shows a code

The setup code of „Linux-Gerät mit Agent“ is made in GateControl and has to get to the computer. Here it is the other way round: the
computer shows eight characters, an administrator types them in GateControl, looks what it is and confirms. Nothing has to be carried
to the computer. The computer's part is the set-up page and the console of `gatecontrol-linux-agent` (`gatecontrol-agent setup`).

`src/services/linuxPairing.js` · `src/routes/api/client/linuxPair.js` (the computer) · `src/routes/api/linuxPairing.js` (the
administrator) · page `/rechner-verbinden` (`linux-pair.njk`, `public/js/linux-pair.js`)

## Steps

1. `POST /api/v1/client/linux-pair/start` (public): `{ name, account, tmux, desktop, system?, newAccount?, admin?, hostKey? }` →
   `{ pairingId, pollSecret, code, expiresAt, interval, link }`. What was chosen on the computer is fixed from here on. `link` is for
   the QR code and only opens the page; neither the id nor the code is in it.
2. The administrator types the code: `POST /api/v1/linux-pairing/look`. The page shows the same code once more and what the computer
   says about itself, headed as such.
3. `POST /api/v1/linux-pairing/approve` or `/decline`.
4. `POST /api/v1/client/linux-pair/poll` with the poll secret: `pending`, `declined`, or exactly once `approved` with a setup code
   (`services/remote/enrollment.issue`, an ordinary code for this administrator) and `order`: `name`, `account`, `tmux`, `desktop` as they
   were shown. The agent redeems the code and does what `order` says, not what a page on the computer says.

## Rules

* Eight characters, 10 minutes, once. 5 wrong codes end a request, 10 lock the account's confirmations for 15 minutes. Only hashes, only in
  memory: a restart ends every open request. At most 10 open requests per address and 500 altogether.
* Only administrators, only with a browser session, only for themselves. An API token is refused.
* **Always freshly confirmed** (passkey, else 2FA code, else password). Not only for an account with administrator rights: whether it
  has them says the computer, and one that somebody foists on you can lie.
* The page says whether the computer reports from the same network as the device it is confirmed on. „Another network“ stands there in
  red. Through the VPN, or with IPv4 here and IPv6 there, it cannot be told, and the page says that.
* What the computer sends is text without control, invisible or direction characters, never markup. `root` and `gatecontrol` are refused.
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
