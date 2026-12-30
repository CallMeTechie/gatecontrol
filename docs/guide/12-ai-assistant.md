# 12. AI assistant

[← Remote maintenance over SSH](11-remote-maintenance-ssh.md) · [Contents](README.md)

The **AI assistant** answers questions about GateControl. It reads the handbook
and looks up what is going on on your server and your gateways. For example: “Do
any certificates expire soon?” or “Why does it report the router as gone every
day?”

> **Good to know:** it changes **nothing** on its own. You can allow it to
> propose changes. They are carried out only once you approve a plan. After the
> installation both are **off**. Only administrators see it.

## What you need

- a key (API key) from **one** of these providers: Claude (Anthropic), ChatGPT
  (OpenAI), Gemini (Google) or OpenRouter,
- credit or a payment method with this provider. A subscription to the
  provider's chat app is usually not enough, the key is billed separately.

The local AI from [chapter 5](05-features.md#local-ai) cannot run the assistant
yet.

## Switching it on

### Step 1: enter the key

1. Open **Settings → Extensions → AI providers**.
2. Click **“Manage”** next to your provider, paste the key and click
   **“Test”**.
3. Switch the provider on.

**Check:** the provider's row says “Connected”.

### Step 2: switch the assistant on

1. Open **Settings → Extensions → AI assistant**.
2. Switch on **“Use the AI assistant”**.
3. Choose the provider and the model under **“Who answers?”**.
4. Set what it may cost at most under **“Monthly limit”** and click “Save”.

**Check:** the top bar shows the button **“AI assistant”**.

## Using it

- **Open:** with the button in the top bar or the handle at the right edge. On a
  PC the page moves aside. In a narrower window the menu on the left folds to its
  icons. In small windows the assistant lies over the page, on a phone it fills
  the screen. There you also find it under **“More” → “AI assistant”**.
- **Collapse:** with the arrow at the top right. Drag the left edge of the
  sidebar to make it wider or narrower.
- **Ask:** write your question and press Enter. Shift and Enter starts a new
  line. The example questions fit the open page.
- **Change the page:** at any time, even while it is still looking things up.
  The conversation goes on on the server.
- **Cancel:** with the square next to the input field.
- **New conversation:** with the plus. You find earlier conversations on the
  assistant's start view.

Above the answer you see where it looked. The small numbers in the text belong
to the sources below. A button under the answer opens the matching page of the
portal. It fills in nothing and triggers nothing.

## Provider, model and effort

The bottom of the sidebar shows who answers. A click on it opens the choice. The
settings have the same choice.

| Choice | What it does |
|---|---|
| Provider | Your questions go to this company. It never silently switches to another one. |
| Model | Larger models usually answer better and cost more. The price is shown below. |
| Effort | How thoroughly the model thinks. More takes longer and costs more. Some models have no control. |

**OpenRouter** is an intermediary: it forwards your questions to the maker of the
model or a data centre. By default GateControl only accepts companies that store
nothing (“Only providers that store nothing”). For some models nobody is left
then, and you get an error message.

## Changes with your approval

If you ask for it, the assistant proposes a **plan**, for example for “Block this
site for the children”. GateControl writes the plan with the real values. You
approve it, then your **server** carries it out. The AI takes no part in that.

### Switching it on

1. Open **Settings → Extensions → AI assistant**.
2. Under **“What may it propose?”**, set the areas you want to **“Ask”**.

| Area | What it can propose |
|---|---|
| Checks | Restart the self-test and the Zigbee diagnosis |
| Backups | Create a backup, at most one a day |
| Alerts | Mute an error message for 7 days, never security or alarm |
| Names | Rename devices and gateways |
| DNS filter | Block or allow a site |
| Routes and certificates | Switch a route on or off, request a certificate again |
| Create web addresses | A new web address in the VPN, see [Setting up a new server](#setting-up-a-new-server) |
| Open web addresses to the internet | With a login in front, see [From the internet, with a login](#from-the-internet-with-a-login) |
| Set up remote access | Add a new server there, with your step at the device |
| Set up phones | Bring the phone of an existing person into the VPN, see [Setting up a phone](#setting-up-a-phone) |
| Zigbee radio | Change the channel, at 03:00 at night |

**Check:** the assistant greets you with “What should I do?”, and the menu shows
**“Approvals”**.

### Reading and approving a plan

Every step shows **Before**, **After** and the risk. Names and addresses have a
border, so that a device name never looks like a sentence of the plan. If the
assistant suggested a value itself or picked a target you did not name, the step
says so.

The buttons are below the last step:

- **Run:** all steps.
- **Only step 1** or **Only the first steps …:** the rest waits. You can run it
  afterwards with a click of its own.
- **Reject:** nothing happens.
- **Do it differently …:** write what should be different. The new plan replaces
  the old one.

Only the button counts. “Yes, do it” in the conversation approves nothing.

If you asked for the plan yourself in this login, the click is enough. On your
phone, after signing in again or for plans of other administrators, you also
confirm with a passkey, otherwise with the code of your 2FA app, otherwise with
your password. A new passkey or 2FA counts for this only after 24 hours. Until
then you confirm as before. If you have just removed your last passkey or your 2FA,
read [this](07-faq.md#removed-the-last-passkey-or-2fa-why-do-i-have-to-wait).

### While it runs and afterwards

- The plan goes on on the server, even if you close the browser.
- **Stop after this step** lets the running step finish.
- After every step the server checks whether it worked. If one fails, the rest
  does not run. You see the reason and what helps.
- **“Confirmation still pending”** means the step was carried out but is not
  proven yet. Certificates sometimes take a while. Check the matching page later.
- **Undo** works as long as nobody has changed these places since. Some steps
  cannot be undone, the plan says so beforehand.

### The page “Approvals”

It shows all plans: **Open**, **Done** and **Expired**. All administrators see
them, but not the conversation behind them. The first decision counts. **“Propose
as a new plan”** turns an expired plan into a new one with freshly read values.

If a plan waits for more than 2 minutes, you get a notification. You can switch
that off in the settings.

### Limits and emergency stop

In the settings you choose how many steps may run per day at most (10 by default)
and how long an open plan is valid (24 hours by default).

**“Stop everything”** also halts watching and orders and cancels open plans at once. A running step still finishes,
and a channel change scheduled for the night is called off. If something could not
be called off or is running right now, it is shown in red. To allow changes again, you confirm that it is
you.

After you restore a backup, all areas are set to “Off”. If you switch the
assistant off, “Approvals” stays in the menu as long as there are plans, so you
can still undo them.

**Always locked** are users and permissions, keys and vault, VPN and firewall,
DHCP and backup line, alarm and doors, and its own settings.

## Setting up a new server

You have a new server in your home network and want to reach it by a name? The
assistant prepares that with you. The web address can only be reached **in the
VPN** at first, even if your domain has another default.

### What you need

- Under **Settings → Extensions → AI assistant**, **“Create web addresses”** is set
  to **“Ask”**. After the installation it is off.
- Your domain is already under **“Domains / Routes”** and has a gateway.
- The address of the server in the home network and the number (the port) your
  program runs under there.

### How it works

1. Write in the sidebar what you want. For example: “My new server is at
   192.0.2.40. It should be reachable at app.example.com.”
2. The card **“Set up a new server”** appears. Enter the port. If you do not know
   it, click **“See what answers”**. Your gateway then tries eight common ports.
3. Click **“Make the plan”**. Nothing has changed yet.
4. Read the plan and click **“Run”**. GateControl **always** asks here whether it
   is you, even if you have only just signed in.

**Check:** below the plan it says “Everything done and checked”, with a button that
opens the address. Switch the VPN on for that, at home as well.

> **Good to know:** what you enter in the card does not go to the AI. But anybody
> can find the name of the web address in public certificate lists, also later on.
> That is true for every web address with a certificate.

### The step at the server

GateControl has no access to the new computer itself. If you asked for a terminal
as well, the plan therefore has a second step for **you**. For this, set **“Set up
remote access”** to “Ask” in the settings of the assistant. The area appears as soon
as the plugin for it is installed.

1. In the card you give a name and choose the account. The default is an account of
   its own (`gcwartung`) without administrator rights.
2. After “Run”, GateControl does the first step and then waits for you. Sign in at
   the new computer and click **“Show the command”**.
3. Copy the line and paste it there. The code in it works for 10 minutes and only
   once. If it has expired, click **“Make a new code”**.
4. You see the computer report. After that GateControl checks everything and
   finishes the plan by itself.

The plan waits for 24 hours. You can close the page and go on later under
**“Approvals”**. Other plans run as usual meanwhile. With **“End here”** you stop:
what is done stays, a code becomes invalid.

> **Know before:** the computer then belongs to the person who approved the plan.
> Only that person gets the command.
> Whether administrators may connect without agreement at the device is your choice
> in the card. The plan says it once more.

### From the internet, with a login

A web address can be reached without the VPN as well. The assistant always puts a
login in front first then: whoever opens the page gets a code to **one** e-mail
address that you choose.

**Check before:** GateControl can send e-mails, and the DNS entry of the web address
leads to your server. In the settings of the assistant, set **“Open web addresses to
the internet”** to “Ask”.

- **New web address:** choose **“From the internet, with a login”** in the card and
  enter the e-mail address.
- **Existing web address:** ask for it, for example “Make haus.example.com reachable
  from the internet”. If there is a login in front already, it stays.

GateControl switches the login on, checks it and only then opens. If that cannot be
checked for sure, the address stays closed.

> **Know before:** the login is for devices in the VPN as well after that. Apps that
> cannot show a login page do not get in any more.

With **“Undo”** the address is only reachable in the VPN again. A newly created one is
removed after that.

### Taking it back

**“Undo”** removes only what this plan created, and only as long as nobody has
changed it. After that you delete the web address by hand under “Domains / Routes”.
A computer that was added is locked, not deleted.

The assistant never puts anything on the internet without a login. Only you can do
that yourself.

## Setting up a phone

The assistant prepares the phone of a person who is already there under
**“Users”**. It never adds new people and does not change their rights.

**Before:** set **“Set up phones”** to “Ask” in the settings of the assistant.
Install the GateControl app on the phone, on an iPhone the WireGuard app.

1. Write for example: “Set up Mia's phone.”
2. Check the person in the card and choose Android or iPhone. Click **“Make the plan”**.
3. Read in the plan what the phone may do afterwards. Click **“Run”** and confirm that
   it is you.
4. Click **“Show the code”** and scan the QR code with the phone. If it is not next to
   you, copy the link and send it directly to the person.
5. If you set up your **own** phone and are reading this on it, tap **“Open on this
   phone”**. On an iPhone you download the file and open it with WireGuard.

**Check:** the step says that the phone belongs to the person and is connected to the
VPN.

> **Careful:** do not open the code of another person on your own phone. If the app is set
> up there already, that is replaced, and the phone belongs to the other person afterwards.
> GateControl asks before.

> **Good to know first:** whoever uses the code first gets the access. Best keep the
> phone next to you, or send the link directly to the person only. It is valid for 10
> minutes. The QR code for an iPhone stays usable afterwards until you lock the device.

**Children:** if the person is a child in a family group, the plan says so and what
holds in the VPN. If the child has times or blocks at home that do not hold in the VPN
in the same way, the assistant makes no plan. First link the child's profile in the DNS
protection for VPN devices with their profile at home.

On the way the rules hold only while the VPN is switched on.

**“Undo”** locks this one phone only.

## Watching by itself

The assistant can check by itself whether something is wrong and tell you what is
going on. If you want, it lays out a plan for it right away. Here too, only what
you approve is changed. After the installation and after an update this is
**off**.

### Switching watching on

1. Open **Settings → Extensions → AI assistant**.
2. Under **“What may it do by itself?”**, set the areas you want:
   - **Watch:** it tells you what is going on.
   - **Also propose:** it lays out a plan for it.
3. If the note “No plan will come yet” appears, click **Set to “Ask”**. It may
   only propose what is also allowed under “What may it propose?”.

| Area | What it notices | What it can propose |
|---|---|---|
| Certificates | Expires soon, renewal failed | Request again |
| Backups and storage | Missing, incomplete, storage target away, disk full | Create a backup |
| Gateways | Away again and again, update failed | Start the self-test |
| Zigbee radio | Devices drop out again and again | Measure again, change the channel at night |
| Internet | Several outages | – |
| New devices in the network | Only number and time | – |

**Check:** when it notices something, the button **“AI assistant”** shows a
number. For the first 15 minutes after a start it does not judge yet.

It never watches people: no presence, no children's devices, no visited sites.

### Reading an observation

The sidebar never opens by itself. When you open it, **“I noticed something”** is
at the top. Click an entry. You see the explanation, the **evidence** and, if
there is one, the plan.

- **Fixed rule, no AI** or **Explained with AI** tells you who wrote it. With the
  AI, **“What was sent?”** shows the exact wording.
- **Run** always asks whether it is you for such plans.
- **It is done:** you fixed it yourself.
- **Stop telling me …:** either only this for 30 days or never such observations.
  If it gets worse, it tells you anyway. GateControl's own notifications stay.
  With Zigbee radio, “Only this” applies to all devices of that gateway.
- **Ask about this …:** starts a conversation about this observation.

If something solves itself, it is only in the history. An open plan for it is
withdrawn. If you reject the same proposal twice, it pauses there for 30 days.

Everything so far is under **“Approvals”**, tab **“Observations”**: Open, Done,
Solved by itself and Muted. The number in the menu only counts plans that wait for
you.

### Giving an order

Orders have a switch of their own: in the settings, first switch on **“Orders”**
under **“Orders and weekly report”**. Then write into the sidebar what it
should keep an eye on. For example: “Let me know when the workshop is away for
more than an hour.”

1. It shows you on a card how it understood you. If it picked a target or a value
   itself, the card clearly says so.
2. If that is right, click **“Create order”**. Only then is it valid. “Yes” in the
   conversation is not enough.
3. If something is wrong, click **“Change …”** and write what should be different.

It does not watch people on order either. If it refuses such a wish, it takes no
more orders in this conversation. Start a new conversation for that.

After that GateControl checks by itself. That costs nothing. Under **“Approvals”**,
tab **“Orders”**, you can pause, resume and delete orders. All administrators see
them, only the person who gave the order gets the notification.

### The weekly report

If you switch on **“Weekly report”**, it arrives on Mondays at 07:40. It compares
the week with the one before and says what needs doing. If nothing happened, there
is no notification. You find all reports under **“Approvals”**, tab
**“Observations”**, at the very bottom.

### What the AI helps with

Fixed rules do almost everything without AI. It only helps with the guess at the
cause and with the text of the weekly report. Data goes out for that **without
anyone asking**. So you switch it on one by one under **“What may the AI help
with?”**. What is sent is written there.

Names never go out. Times do, and with Zigbee radio they reveal habits, such as
when you sleep. If you do not want that, leave it off there.

### Quiet hours, budget, limits

- **Quiet hours** (22:00 to 07:00 by default): it collects and then tells you
  once. Alarm and other notifications arrive as before.
- **Its own budget** (€5 by default): a part of your monthly limit. When it is
  used up, it keeps watching without AI.
- **Limits:** at most 3 open proposals and 3 notifications a day, both can be
  changed.

The emergency stop is now called **“Stop everything”** and also stops watching and
orders. After you restore a backup, everything is set to “Off” and orders are
paused.

## Privacy

**Before anything goes out, GateControl replaces:**

- names and user names of all GateControl users, also inside device names,
- IP and MAC addresses, domains and e-mail addresses.

“Kim's laptop” becomes “[Person-1]'s laptop”, for example. In the answer your
server puts the right names back. Keys, tokens and passwords are removed
completely. Still, never put them into a question.

**Sent nevertheless:**

- the rest of your question,
- names of devices, rooms and gateways. **“Replace device names too”** stops
  that. Answers become less precise,
- times, states and versions.

> **Important:** GateControl does not know the names of people **without a
> GateControl account** and does not replace them. Examples are guests, children
> or a device called “Anna's room”. For device names, **“Replace device names
> too”** helps, in your own question it does not. Leave such names out there.

Alerts, notifications and logs never go out in their wording, only their kind,
time and number. Texts of plugins that are not signed by GateControl are replaced
just like what you type yourself.

Replacing protects, but it does not make the data anonymous. What the provider
stores is governed by your contract with them.

**Check it yourself:** under every answer there is **“What was sent”**. It shows
the exact wording and what was replaced.

**Areas:** under **“Where may it look?”** you switch areas off. “People and their
devices” is off at first. **Always locked** are the vault, mails, chats,
locations, camera pictures, keys and tokens.

**History:** your conversations are stored encrypted on your server. Only you can
see them, not even other administrators. They are deleted after 30 days. You can
change the number of days or delete them at once with **“Delete my history”**.
Backups do not contain them.

## Costs

The provider charges for every question. GateControl keeps count and stops at the
**monthly limit** you set yourself. The default is €20.

- The limit is for the assistant only. Plugins such as Mail and Drive have their
  own budget under “AI providers”. The page shows both and the sum.
- You get a notification at 80%. Once the rest is not enough for a question, it answers again on
  the 1st of the next month, or as soon as you raise the limit.
- At €0 only free models answer.
- Where it says “estimated”, GateControl does not know the exact price. The
  provider's bill is what counts.
- A cancelled or failed question can cost something too. If the provider does not
  say how much, GateControl counts the highest possible amount.

**Saving money:** a smaller model, a lower effort, a new conversation for a new
topic.

## Limits

- **It can be wrong.** Check important things with the sources.
- **It changes nothing without your approval.** If an area is off or locked, it
  tells you where to do it yourself.
- A plan has at most 5 steps, and only one runs at a time.
- It looks things up at most 16 times per question. It can still lay out a plan or
  an order after that. Your monthly limit bounds what a question may cost.
- It does not write out commands itself, so nothing wrong gets into your terminal.
  It points to the source. Open it, you can copy the command there.
- It knows only what GateControl knows, and the handbook. It does not search the
  internet.
- Only one question per person runs at a time. At most 30 questions per hour are
  possible, you can change that.
- It never shows links or pictures, for security reasons.

## Troubleshooting

#### The button is missing

The assistant is off, or you are not an administrator. If the server's `.env`
says `GC_AI=off`, AI is switched off altogether.

#### “No provider”

The key is missing or invalid, or the provider is switched off. Open **Settings →
AI providers** and click “Test”.

#### “Model no longer available”

The provider has retired the model. Choose another one at the bottom of the
sidebar.

#### The provider does not answer

Usually it is overloaded. Your question is saved. Click **“Try again”** after a
few minutes. It goes on with what it has just looked up, for up to 15 minutes.
After that it looks again.

#### “The model wrote no answer”

The server has already asked once more. “Found so far” holds the sources it has
read. Click **“Try again”** or ask the parts of your question one by one.

#### “Limit reached”

Raise the monthly limit in the settings or wait until the 1st. You can still
search the handbook yourself in the assistant.

#### It does not propose a plan

The area is set to “Off”, or the emergency stop is on. You find both under
**Settings → AI assistant**.

#### A plan cannot be run

The reason is shown below the plan. If another plan is already running, wait
until it is done. You find it under **“Approvals”**. If the daily limit is
reached, raise it in the settings or wait until tomorrow.

#### “… is not in the network of …”

A new web address may only lead to a device in the home network of the gateway the
domain belongs to. Check the address. If the server is somewhere else, use a domain
that belongs to the gateway there.

#### “The server does not answer on port … yet”

The web address is created and protected. Start the program on the server. If it
only runs for the server itself, set it to answer in the home network as well. Then
click **“Check again”**.

#### “The gateway … cannot be reached right now”

That is why GateControl could not check whether the server answers. Check that the
gateway has power and internet. Once it is back, click **“Check again”**. Undoing
works without the gateway as well.

#### “… does not point at GateControl yet”

At your domain provider, enter for this web address the address GateControl shows
you under **“SSL / Certificates”**. This can take up to a day. Until then the browser
warns. Then click **“Check again”**.

#### It reports nothing by itself

Check under **Settings → AI assistant** whether the area is on under “What may it
do by itself?” and whether the emergency stop is off. During the quiet hours it
only collects. If GateControl has already sent a notification about the same
thing, the assistant sends no second one, not even with a plan. You then find the
plan by the number in the menu and under **“Approvals”**.

#### “Very many alerts at once”

Usually a gateway or the internet is away, and much depends on it. It bundles the
alerts. Proposals and AI pause until it calms down.

#### “The plan has changed”

Read it again before you decide. Only what you see right now is ever approved.
