# 13. MCP access for Claude Code

[← AI assistant](12-ai-assistant.md) · [Contents](README.md)

**Claude Code** is an AI tool that works on your computer. You can allow it to
look things up in GateControl and to propose changes. Then you ask it, for
example: “Why is the gateway gone?” or say: “Switch on the preview for the
customer.”

**MCP** is the interface through which such AI tools talk to GateControl. That is
why the page for it is called **“MCP access”**.

> **Good to know:** What reaches the internet you **always confirm yourself**,
> with a passkey or 2FA code. Claude never gets fields with keys or passwords.
> After the update everything is **off**.

## What you need

- a Linux computer with the GateControl agent, on which Claude Code runs,
- an administrator account,
- a **passkey** or a **2FA app**. A password is not enough. Your first one
  counts here after 24 hours, another one after 7 days,
- a licence that includes API access.

## Connecting

1. Open **Settings → MCP access** and click **“Open”** at the Linux computer.
   You also get there from **Peers / Clients**: “⋯” of the computer, then
   **“MCP access”**.
2. Click **“Connect Claude Code”**.
3. Type the account under which Claude Code runs on the computer. `root` does not work.
4. Confirm with your passkey or the code of your 2FA app. This does not work on
   the computer itself, because Claude works there. Use your phone, for example.
5. Run the command shown on the computer, under exactly this account. There is
   no key in it.
6. Restart Claude Code.

**Check:** The page says “Claude is connected”.

## What Claude may do

You set for every area what applies:

| Area | What belongs to it | Possible |
|---|---|---|
| Looking things up | State, lists, logs | Alone, Off |
| Web addresses, only in the VPN | making and closing them for this computer | Alone, Ask, Off |
| Opening to the internet | Making, changing, switching and deleting web addresses and hosts; saying who gets in | Ask, Off |
| Devices and gateways | Changing names, notes, tags and locations, checking and updating gateways, setting up groups of gateways, switching devices on and off | Alone, Ask, Off |
| Home network | Renaming sensors, looking for devices and printers, measuring Zigbee and Wi-Fi, switching functions of a gateway, setting up the DNS filter, address assignment, backup line and Wi-Fi guard | Alone, Ask, Off |
| Backup and updates | Starting and checking a backup, updating GateControl | Ask, Off |
| Server and protection | Change the DNS servers for all devices, on trial | Ask, Off |

“Alone” means: without asking you. For your own devices Claude asks all the same.
It also always asks before it switches a device on or off, changes its name in the
VPN or edits the list of locations. It cannot switch off your own devices or the
computer it works on at all.

For your web addresses Claude asks before every change, also when they only work in
the VPN. Opening something to the internet is always a request of its own with a
warning. If an address is on the internet already, the page also warns when Claude
only leads it elsewhere. It cannot change addresses you reach GateControl itself
through.

Claude can also change **who gets in**: the sign-in in front of a web address, which
devices reach it, at what times, and end share links. If more people get in than before,
that is a request of its own. For a sign-in check the e-mail address: whoever reads it
gets the code. Claude can neither see nor set passwords.

If you had connected Claude before, the new areas are **off** until you switch
them on.

If Claude can do more in an area after an update, it asks there again until you
choose “Alone” anew. If it changes very much in a short time, it asks about
everything until you confirm something.

### Updating and grouping gateways

On the page “Gateways” a **group of gateways** is called **pool**: when one gateway fails, the
next one takes over. Claude can make, change and dissolve groups, and update the software of a
gateway. It **always** asks for that, also when the area is set to “Alone” or you have given it
access for a while.

- **Update:** the gateway is away for some minutes afterwards. The page tells you before whether
  the internet may be missing at home, and which gateway takes over meanwhile.
- **Never two at once:** GateControl updates gateways of the same group or home one after the
  other. The next one only goes when the first one works again. This also holds when you press
  “Update” yourself.
- **Dissolving a group:** web addresses that lead through it depend on a single gateway
  afterwards. This cannot be taken back.
- **Port of a gateway:** only change it when it is set the same way at the gateway itself. All web
  addresses of the gateway lead to the program that runs at this port.

#### “The gateway did not answer”

The update may be running all the same. Do not start it again. Look at the page “Gateways” after
a few minutes to see which version it has.

### Backup and updates

Claude can start a backup, check the newest one at a storage target and update GateControl. It
**always** asks for that, also with access for a while. If the computer was connected before,
this area is off at first; set it to “Ask” when you need it.

- **Starting a backup:** the page says where the backup goes and whether an older one is deleted
  for it.
- **Checking a backup:** GateControl fetches the backup from the storage target and opens it as a
  test. The result is in the request afterwards. A backup that lies only on the server cannot be
  checked this way.
- **Updating GateControl:** the server is away for some minutes afterwards, the VPN is cut and
  connects again. If the last backup is older than a day, the page warns you. Start a new one
  first then.

Only you yourself can put in or delete backups and delete logs.

### In the home network

Without asking, Claude may only search and measure here, when you set the area to “Alone”. For
everything else it **always** asks. The page spells out beforehand what changes.

| Topic | What Claude can set up |
|---|---|
| Sensors and functions | Rename sensors, switch functions of a gateway on and off, empty the cache, measure the internet line |
| DNS filter | On and off, Quad9 or Cloudflare, exceptions, block lists and times for all devices |
| TVs | Make them household devices |
| Address assignment (DHCP) | Range, prepare, on and off, gateways that stand by |
| House failover | Address, gateways and data, on and off |
| Backup line | Backup router, on and off, data |
| Wi-Fi guard | On and off, when it gives an alarm, radio sensor |
| Zigbee | Pair and remove devices, change the channel at night |

**Zigbee:**

- **Pairing:** the network is open for 3 minutes. Press the pairing button of the new device
  within that time.
- **Removing:** only works with zigbee2mqtt.
- **Changing the channel:** only works with deCONZ, and always at 03:00 at night. Until then you
  can cancel it. If the home alarm is armed then, or the access for Claude is switched off, the
  change does not run and you get a notice. You may have to pair one or two devices again afterwards.

**Devices and people:** Claude does not see which devices are at home. So it cannot change
profiles of people yet, give a device a fixed address, rename one, or mark a Wi-Fi alarm as
seen. Do that yourself in GateControl.

**Only you enter this yourself:** a DNS server of your own. It would see every page your devices
open.

#### DNS filter

When something becomes looser, the page says what is no longer blocked, for times with the day and
the hour. Read that carefully when children are concerned. If you change from Quad9 to Cloudflare,
the provider itself no longer blocks known malicious sites.

With several gateways at home the filter goes for all of them. While they are set up differently,
Claude changes nothing. Choose yourself first which filter holds, in the tab “DNS filter” of one
of the gateways. Claude cannot do that for you.

#### Allowing a blocked page for a short time

Claude can allow a page for one hour on one of your own VPN devices. You confirm it every
time. Pages reported as dangerous stay blocked. Other administrators only see “a page” and the
device. They can still reject it.

#### TVs

A household device belongs to nobody. Mails, chats and notes of the person no longer show there.
What you released for the TV itself stays reachable for everybody in front of it. The page names
these addresses. The way back is by hand only.

#### Address assignment and house failover

- **Switching on:** The gateway begins only when you have switched off the address assignment in
  the home router.
- **Switching off:** Nobody hands out addresses then until you switch that on again in the home
  router. Otherwise devices lose their connection little by little, your phone in the Wi-Fi as well.
- **New range:** Devices with an address outside it soon get another one. Fixed addresses stay.

Claude refuses what would disturb your network: a range with the fixed address of another gateway,
switching off the address assignment while the house failover is on, and other gateways that
stand by while the first one is offline. If the first one does not come back, give the address
assignment back to the home router and set it up anew on another gateway.

#### Backup line

While the gateway is on the backup line, Claude changes nothing about that line. Otherwise the
gateway might be gone. When the data of a month is used up, the tunnel pauses until the next month.
Alarms still arrive.

### Network change on trial

Some changes can cut your way to GateControl or to a gateway:

- the DNS servers for all devices (area “Server and protection”),
- the DNS filter at home, on or off,
- backup router and switch of the backup line.

After you confirmed them, they count for **3 minutes on trial** first:

1. Try out whether everything works. The page tells you with what.
2. Press **“Works”**. Then the change stays.
3. If you press nothing, or no longer reach the page, GateControl puts back the old
   state by itself after 3 minutes. You do not have to do anything.

If you change the same setting yourself meanwhile, yours counts. There is only one trial at a
time.

#### DNS servers for all devices

Read the notes on the page before you confirm. A DNS server sees which pages your devices
open, and can give false answers. You do not notice that when trying it out. The GateControl
app on phones, tablets, TVs and Windows PCs takes the servers over. All other devices, and
those with DNS servers of their own, keep theirs.

Try it out with a device that has the GateControl app and is connected to the VPN. If the page
asks for it, connect the VPN once more.

Connected devices get the old state by themselves when they reach GateControl. If one does
not find pages any more, switch the VPN there off and on again.

Do not download a WireGuard file or QR code during the trial: the new DNS server stays in
it for good.

#### DNS filter and backup line

“Works” is possible only when the gateway has taken the change over, mostly after a few seconds.
While it is offline, the trial has not begun there. The 3 minutes go on all the same.

For the DNS filter open a page at home in the Wi-Fi, best without the VPN. If the gateway stands as
DNS server in your home router, empty that field **before** you switch the filter off. Otherwise
your devices find no pages any more.

If the backup line jumps in during the trial, it is not put back while the gateway is on it. You
get a notice. GateControl puts it back as soon as the main line works again. Before that you can
press **“Works”** or **“Put it back now anyway”**. If the old setting does not work, the gateway is
then gone until the main line works again.

### Domain for Claude

Set below which domain Claude may make addresses without asking, for example
`werkstatt.example.com`. Such addresses only work in the VPN and only lead to
this computer. Without a domain Claude asks for every address.

> **Good to know:** With a public domain every name then stands in public lists
> for good, even if the address only works in the VPN.

Addresses on the internet close by themselves after 24 hours, after 7 days at
the latest. This also holds while Claude is stopped, and when you have changed
the address. If it should stay, open it under **Domains / Routes** and click
**“Keep”**. Then it is yours, and Claude does not close it any more.
If you put in an older backup later, the old end holds again. Then click **“Keep”**
once more.

> **Good to know:** With every request your program sees the VPN address of
> GateControl, not that of the visitor. If it lets anybody from the VPN in
> without signing in, that holds for everyone who can open the web address.

## When Claude asks for permission

1. Your phone says “Claude asks for permission”. Tap **“View”** and sign in. You
   also find the request under **Settings → MCP access**.
2. Read what changes. GateControl writes these facts. What Claude writes stands
   apart below them.
3. Tap **“Confirm with passkey”** or **“Reject”**.

If Claude renamed a device, its old name stands there as well for a week.

For a new address on the internet you can choose **“Rather with a sign-in in
front”**. Then only whoever has the code from your mailbox gets in. GateControl
needs a mail server for that.

The confirmation counts only for exactly this change. If something is different
by then, nothing happens. Without an answer the request expires after 15 minutes.

## Taking something back

Open **“Log”** and click **“Take back”** at the change. You see what applies
then and confirm it. This also works while Claude is stopped or switched off. If
somebody changed the same place since, nothing happens.

## Seeing what it did

**“Log”** shows every change and who allowed it, and per hour how often Claude
looked something up and what exactly.
What it saw is not stored. It also shows who changed the access.

## Switching off and stopping

- The switch at the top switches off this one access, at once.
- **“Stop everything”** blocks Claude on every computer. You can allow it again
  only with a passkey or 2FA code.

An access goes off by itself when your sign-in changes (password, e-mail
address, passkey, 2FA) or the computer does (address, key, owner, agent). You
get a notice and switch it on again.

If you remove an access, its web addresses stay. The window shows you which.
With **“Close them, too”** they go at the same time.

## In the Claude app and in cloud sessions

Claude can look things up in GateControl without your computer as well: from claude.ai, from
your phone and from cloud sessions. This is a way in of its own from the internet, and it is
**off** after the update.

### Switching it on

You need a **passkey** that already counts. A password or a 2FA app is not enough here. If you
have none yet, the page leads you there.

1. Open **Settings → MCP access**, click **“Set up”** next to “Claude over the internet”, then
   **“Switch on”**.
   This does not work from a computer on which Claude Code works. Take your phone, for example.
2. Check the suggested name, for example `claude.example.com`. If your domain has a wildcard
   entry (`*`), there is nothing else to do. Otherwise the page tells you which entry to add at
   your DNS provider.
3. Choose the passkey you want to confirm with. Take one on a different device from the one you
   work with Claude on.
4. Copy your address and open the connectors in Claude. Click **“+ Add”**, then **“Add custom
   connector”**. Put in the address, click **“Continue”** and then **“Add”**. You have 30
   minutes for that.
5. Claude opens a page of GateControl. Choose what Claude may see and agree with the passkey.

> **Important:** Agree only if you have just pressed “Connect” in Claude yourself. Do not pass
> your address on.

### What Claude sees

You allow each section on its own: state and problems, web addresses, devices and gateways, home
network, plugins. Switching one off works at once, switching one on you confirm with the passkey.

- Claude never sees here whether the device of a person is online right now.
- Problems name the web address concerned only if you allow “Web addresses” as well.
- What Claude looks up goes to Anthropic and stands in your conversations afterwards.

### What Claude may change

Nothing at first. On the page you set each area to **“Ask”** or **“Off”**:

| Area | What belongs to it |
|---|---|
| Change web addresses | make them in the VPN, rename, lead elsewhere, switch on and off |
| Open to the internet | everything that anybody can reach afterwards, also changes to devices and pools an open web address leads through |
| Devices and gateways | names, tags, switch on and off, updates of gateways, pools |
| Home network | address assignment, house failover, backup line, cache |

- Claude asks **every time**. “Alone” and “access for a while” do not exist here.
- Only the passkey you chose when you set it up counts. A code from the 2FA app is not enough.
- Claude can only change what it may see as well.
- Claude cannot **delete** anything here. What it made you take back yourself in the log with
  **“Undo”**.
- These stay out of it: who gets in, protection and the DNS filter, people, Zigbee and smart home,
  the server and backups.

The page of the request says at the top that it came over the internet. Confirm it only if you are
working on that with Claude yourself right now.

### Extending and ending

- The access lasts **30 days**. In the last week **“Extend”** appears. To extend it, remove
  the connector in Claude and add it again.
- **“End”** takes the access from one person, **“Switch off”** from everybody. Every administrator
  can do both. Afterwards you connect Claude again. Remove the connector in Claude yourself.
- After **“Stop everything”**, after a changed sign-in and after a backup was restored the access
  is over as well.

> **Important:** If you want to move the name to another server or give up the domain, click
> “Switch off” **first**. Otherwise Claude sends its keys to whoever has the name afterwards.

## “New passkey for your account”

You get this notice when a passkey or a 2FA app is added to your account. If it
was you, there is nothing to do. If not, press **“That was not me”**. This works
without signing in. After that

- Claude is stopped everywhere,
- you are signed out everywhere,
- the new one is removed.

There are two exceptions:

- **It counts already.** Then it stays, and a second notice tells you what to
  do: sign in, remove it, change your password.
- **It is the only one.** Then it stays too, but never counts for Claude. If a
  stranger set up a 2FA app for you and you had none before, your password alone
  no longer gets you in. Ask another administrator to reset your 2FA under
  **Users**, and change your password.

> **Tip:** Set up two ways, for example a passkey on your phone and a 2FA app.
> Then you do not lose access when one of them is gone.

## What you should know

- Claude sees real names, addresses and log lines of your network. They go to
  the provider of Claude.
- It does not see what single people did: activity, sign-ins, web addresses they
  opened and devices in the home network stay hidden.
- GateControl takes out what looks like a password or a key. In free text this is
  not certain. So never write passwords into names or descriptions.
- Every program in the same account of the computer can use the access as well,
  and so can `root` on that computer.
- The access of a computer works only through the VPN. Only the access for the Claude app can be
  reached from the internet, and only if you switch it on.
- After 600 lookups in an hour Claude waits until the next full hour.

## Troubleshooting

#### Claude says it cannot change anything right now

- **Gateways are being made alike:** Your gateways at home have different DNS filters. If the tab
  “DNS filter” asks which one holds, choose there. Otherwise wait a few
  minutes.
- **Another trial is running:** End it first with “Works” or “Put back now”.
- **The gateway is on the backup line:** Wait until the main line works again.

#### “Network change not put back yet”

For more than an hour the gateway has been on the backup line, or it is not heard of any more. Open
the change from the dashboard. If the new backup line works, press “Works”.

#### Claude cannot connect over the internet

- Is the half hour over? Click “Connect Claude” on the page once more.
- Is there an old address in Claude? Remove the connector there and add it again with the address
  the page shows.
- Does it say “This request does not exist any more”? Start connecting in Claude once more and
  sign in as the person the address belongs to.

#### “Claude works on this computer”

You are confirming from the computer you want to connect. Open GateControl on
another device.

#### “Claude works on the GateControl server itself here”

Claude Code runs on the same computer as GateControl. Then you confirm only with
another device over the VPN, for example your phone: switch the VPN on and open
the notification. Rejecting and stopping work from anywhere.

The same then holds when you want to connect Claude over the internet, extend
that access or allow it more. If you have no other device in the VPN yet, set one
up under “Devices”. If you remove the access for Claude on the server, this holds
for another 24 hours. The page says until when.

Single requests that Claude makes over the internet you still confirm from
anywhere with your passkey, also without the VPN. Use your phone or another
computer for that, **not the browser on the server**. GateControl cannot reliably
tell whether you are sitting there, and does not stop you.

**Caution:** Use an account for Claude there that cannot become root and may not
use Docker. An account with these rights can get around every question.

#### It stays at “Waiting for Claude Code”

- Did you run the command under the account you typed?
- Did you restart Claude Code after that?
- Is the computer online in GateControl, and is its agent up to date?
