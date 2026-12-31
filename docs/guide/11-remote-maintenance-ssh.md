# 11. Remote maintenance over SSH

[← House failover](10-house-failover.md) · [Contents](README.md)

With **remote maintenance over SSH** you open a terminal on your gateway right
in the portal – for example to see why a service does not run. There is a
**GateControl SSH key** of its own for it. You copy no key onto the SD card and
open no port in your router.

> **State of this version:** everything is optional and **off by default**.
> Only administrators can use it. The function is part of the GateControl core –
> you do not need the plugin “Remote access” (licence) for it.

## What is it?

- Your server has **exactly one** SSH key for the gateways (type ed25519). You
  create it once with one click.
- The **private part** stays encrypted on the server. Nobody sees it, nobody
  can download it.
- The **public part** goes to the gateways you switch remote maintenance on
  for. That happens automatically with the next sync of their settings
  (config pull) – through the VPN tunnel.
- In the portal you click **“Open terminal”** on the gateway page, confirm once
  more – and you are signed in on the gateway (user `gcadmin`, with `sudo`).

## Security model in plain words

Think of the key as a house key that lies in a safe in the server and **never
leaves the safe**:

1. **Only from the tunnel.** On the gateway GateControl's key is preceded by
   `from="<address of the server in the VPN>"`. Even someone who had the key
   could do nothing with it from outside the tunnel.
2. **Key only, no password.** There is no password sign-in, not even as a
   fallback. Port, agent and X11 forwarding are off.
3. **sshd only in the VPN.** As long as you have not added a key of your own,
   SSH on the Pi listens **only on the VPN address** – port 22 is closed in the
   home network.
4. **The host key is pinned.** The gateway reports its host key in its
   heartbeat. GateControl connects only to exactly that key. If it differs, the
   connection is blocked – there is no “connect anyway”.
5. **Administrators only, with a confirmation.** Before **every** session you
   confirm once more: with your **passkey**, otherwise with the code of your
   **2FA app**. (Without a passkey and without 2FA you confirm with your
   password – better set up one of the two.) A new passkey or new 2FA counts
   here only **24 hours** after it was set up; until then you confirm as before.
   If you remove your last passkey or 2FA yourself, the password is enough here
   only 24 hours later as well.
6. **Everything is logged.** Every session is in the activity log (“SSH session
   on gateway … started/ended”), every administrator gets a notification. With
   a recordings drive set up, the session is recorded (screen output only, no
   keystrokes).
7. **Limits.** One session per gateway and administrator, ends after 30 minutes
   without input, after 8 hours at the latest. Signing out of GateControl also
   ends the terminals you opened from this sign-in. Whatever runs in tmux keeps
   running on the gateway. If your access is withdrawn or the gateway is
   blocked, the session ends at once.

## Set-up

### Step 1: allow it and create the key

1. Open **Settings → Security → Remote maintenance (SSH)**.
2. Switch on **“Allow SSH remote maintenance of gateways”**.
3. Click **“Create now”**.

**Check:** The card shows type `ed25519`, a fingerprint (`SHA256:…`) and the
public part, which ends with `gatecontrol:server`.

### Step 2: switch it on per platform

| Platform | On/off from the portal | What SSH reaches |
|---|---|---|
| Raspberry Pi (image) | yes, automatic | the Pi itself (`gcadmin`, `sudo`) |
| Proxmox (LXC, native) | yes, automatic | only the LXC container, **not** the Proxmox host |
| Linux with Docker | no – line by hand or once with a password | the computer, if SSH runs there |
| Synology NAS | no – line by hand or once with a password | DSM, if SSH is enabled in DSM |

#### Raspberry Pi

- **New gateway:** in the assistant, **step 2 → “Advanced”**, choose **“Use
  the GateControl key”** under “SSH key for remote maintenance”. The Pi gets
  the key after it first connected – not over the SD card.
- **Existing gateway:** open the gateway → tab **“Features”** → card
  **“Remote maintenance over SSH”** → switch on.
- If it says **“Update needed”**, the gateway version is older than 1.60.0.
  After the update to 1.60.0 or newer you can switch it on.
- If it says **“New Pi image needed”**, the SD card was flashed with an image
  before 1.60.0. The feature needs a service on the Pi itself. Retrofit once
  (the command is shown at the card) or flash again
  ([6.5](06-updating-a-gateway.md#65-raspberry-pi-flashing-a-new-image)); afterwards such parts come with every update.
- If it says **“Comes with the update”**, the Pi already has the host updater:
  the next gateway update brings the service.

**Check:** After a minute or two the card shows “Status: SSH on, key only” and
“Host key: pinned SHA256:…”.

#### Proxmox (LXC)

As on the Pi: the switch in the tab “Features”. GateControl sets up SSH **only
in the LXC container**. If SSH already ran in the container (your own access),
it stays as it is – GateControl only adds its line. If `openssh-server` is
missing, the card says so; install it in the container with
`apt-get install openssh-server`.

#### Linux with Docker and Synology

The gateway runs in a container there and must **not** change your computer's
SSH access. You have two ways:

1. **“Copy key line”** and add it yourself to `~/.ssh/authorized_keys` of the
   account you want. Name the account in the field “Account on the computer”.
2. **“Set up once with a password …”**: GateControl signs in once with that
   account's password through the tunnel, adds its line and checks the sign-in
   with the key. The first time you compare the host key's fingerprint. The
   password is **not stored**.

On a Synology, SSH must be on in DSM (Control Panel → Terminal & SNMP).

### Step 3: open the terminal

1. Open the gateway → tab “Features” → **“Open terminal”**.
2. The dialog says whether the host key is pinned and whether it records.
3. Confirm with your passkey or 2FA code → **“Confirm and open”**.

**Check:** The terminal shows “SSH · <gateway> · gcadmin” on top and a prompt
like `gcadmin@gw-keller:~$`.

### Step 4: view and transfer files (optional)

Without typing commands you can also view, upload, download, rename and delete
files on the gateway.

1. Open **Settings › Remote maintenance over SSH** and switch on **Allow files
   on gateways**. The switch is off at first.
2. On the gateway page, under **Features**, click **Files** and confirm as for
   the terminal. While the terminal is open, **Files** is there as well.

Good to know:

- What you delete stays in the **bin** for 30 days and can be brought back.
- For files that belong to the system there is **Open as administrator**. A red
  bar shows while it applies.
- Files the next update of the gateway replaces are marked.
- Who uploads, downloads, changes or deletes what is in the log, never the
  contents.
- After 30 minutes without use it ends. Switching it off ends the files at once.

## Using the key in Remote access too

The same key is the sign-in **“GateControl key”** in the plugin **“Remote
access”** – for SSH devices and for computers with the Linux agent. The switch
**“Also use in Remote access”** on the card is on by default (it only takes
effect while remote maintenance is allowed).

- Only an administrator can **choose** the GateControl key. Who may use a
  device is still decided by the device's rights.
- **Adding it:** “Add automatically” (username and password once, the host key
  is checked first, the password is not stored) or “Add the line yourself”
  (copy, paste on the device, “Test”).
- **Switching over:** a device with its own device key is switched with
  “Switch to the GateControl key” – without a password, GateControl signs in
  with the old key.
- **Safe:** the plugin only knows the reference “GateControl key”, never the
  key. GateControl puts the key in when it connects, only for registered
  devices with a pinned host key and never for a gateway. Every line is only
  valid from the server's address (`from=`), without forwarding and without
  `~/.ssh/rc` (`no-user-rc`).

**Gateways in Remote access:** gateways with remote maintenance switched on show
up in Remote access by themselves (badge “Remote maintenance”). “Open terminal
…” opens GateControl's terminal: it asks for your confirmation first (passkey,
2FA code or password), there is one session per gateway and person, the session
is recorded (can be switched off) and is in the activity log marked “via Remote
access”. By default only administrators see gateways there. With **“Share
gateways in Remote access”** (off by default) a gateway can be shared with users
there – the confirmation stays.

**Used by:** the card counts the gateways, agent computers and devices that hold
the line. “List” shows every place with its state – also “line still present”
after a revocation (with “Remove” and “Forget”).

## Changing or revoking the key

- **Change key …** (recommended after 12 months – the card reminds you):
  GateControl creates a new key. Both stay valid until the change is finished.
  - Gateways (Pi, Proxmox) fetch it with their sync.
  - Agent computers with a current agent get it with their heartbeat.
  - For Docker/Synology, devices and older agents GateControl signs in with the
    old key and adds the new one – **without a password**. A job retries every
    5 minutes, for offline targets over days too.
  - The card shows the progress (“7 of 9”) and per target “done”, “waiting”,
    “offline, waiting”, “old active, new missing”, “missing” or “update needed”.
    “Retry open ones” starts a run at once.
  - When all are done, GateControl finishes by itself, deletes the old private
    key and takes the old line out everywhere.
  - **“Finish now …”** works at any time, but only with the **warning list** and
    the tick “I have read the list”: gateways that sync “follow later”, every
    other open target is locked out afterwards until you add the line again (in
    Remote access “Add with password …”).
  - If a change runs longer than 14 days, a note appears.
- **Revoke …**: the private key is **deleted at once**. Nobody can sign in with
  it any more, open sessions end – in Remote access too. With the tick **“Remove
  the lines everywhere first (a try)”** GateControl first signs in to devices,
  Docker/Synology and older agents and takes the line out. If you suspect a
  leak, revoke at once without the tick. The public line leaves the gateways
  with their next sync – it is worthless until then. The list shows “line still
  present” until every place caught up.
- **Lock out one gateway only:** switch remote maintenance off on its page.
- **Gateway deleted:** open sessions end, its pinned host key is deleted too.

## Backup note (GC_ENCRYPTION_KEY)

The private key is in the backup – **encrypted** with your server's
`GC_ENCRYPTION_KEY`. Keep that value from the `.env` in a safe place (for
example in your password manager).

- Restore **with the same** `GC_ENCRYPTION_KEY`: everything goes on.
- Restore **with another one**: the card shows “Key unreadable”. Click
  **“Create new”**. The new public key reaches every gateway with the next
  sync – you need no SSH for the repair.

## Troubleshooting

| Message | What helps |
|---|---|
| “Update needed” | Update the gateway ([chapter 6](06-updating-a-gateway.md)). |
| “Comes with the update” | The Pi has the host updater: the next gateway update brings the parts on the Pi ([6.5](06-updating-a-gateway.md#65-raspberry-pi-flashing-a-new-image)). |
| “New Pi image needed” | Retrofit once (command at the card) or flash a current Pi image ([6.5](06-updating-a-gateway.md#65-raspberry-pi-flashing-a-new-image)); a gateway update alone does not help here. |
| “Being set up” stays | Is the gateway online? The key comes with the next sync. On the Pi: `journalctl -u gatecontrol-ssh -b`. |
| Error “The VPN address is not on any interface yet” | Check the tunnel; the next start of the gateway applies it again. |
| Error “openssh-server is missing” | Proxmox LXC: `apt-get install openssh-server`. |
| Terminal: “host key does not match” | Was the Pi reinstalled? Then it reports its new host key itself in its next heartbeat and it works again. Otherwise: do not connect – this can be an attack. |
| Terminal: “sign-in refused” | Check the status on the gateway page (did the key arrive?). Docker/Synology: is the line in the right account? |
| “The confirmation did not work” | Passkey or 2FA code once more; after five failed attempts wait ten minutes. A passkey counts only 24 hours after it was set up. |
| “Without recording” | No recordings drive is set up. The session runs anyway and is logged. |

On the Pi you can look:

```bash
sudo cat /opt/gatecontrol-gateway/gateway-state/ssh-status
journalctl -u gatecontrol-ssh -b
```

## FAQ

#### Can I use my own key as well?

Yes. An own key (“Paste your own key” in the assistant or `SSH_AUTHORIZED_KEY`
in `settings.txt`) stays next to GateControl's line. Then SSH also listens in
the home network – GateControl's key is still only valid from the tunnel.

#### Is the key on the SD card?

No. Nothing of it is on the card. The Pi only gets the public part, through the
tunnel, after it first connected.

#### Can a plugin use the key?

Never read it. The key belongs to the core; no plugin can read, list or export
it. The plugin “Remote access” may use it as a sign-in (switch “Also use in
Remote access”): it only knows the reference, GateControl puts the key in when
it connects – only for registered devices with a pinned host key, never for a
gateway. The plugin opens gateways only through GateControl's terminal with the
confirmation.

#### Does it work from the Android or Windows app?

Not yet. Remote maintenance runs in the browser for now.

#### What happens to open sessions when I switch it off?

They end at once. With the next sync GateControl's line leaves the gateway;
without an own key the Pi switches SSH off again.

#### Where is the technical side described?

In [feature-gateway-ssh.md](../feature-gateway-ssh.md) and in the
[gateway repository](https://github.com/CallMeTechie/gatecontrol-gateway/blob/main/docs/deployment/raspberry-pi.md).

Continue with [chapter 12: AI assistant](12-ai-assistant.md) – ask instead of searching.
