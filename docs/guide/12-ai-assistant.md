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
  the screen.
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

**“Stop all changes”** cancels open plans at once. A running step still finishes,
and a channel change scheduled for the night is called off. If something could not
be called off or is running right now, it is shown in red. To allow changes again, you confirm that it is
you.

After you restore a backup, all areas are set to “Off”. If you switch the
assistant off, “Approvals” stays in the menu as long as there are plans, so you
can still undo them.

**Always locked** are users and permissions, keys and vault, VPN and firewall,
DHCP and backup line, alarm and doors, and its own settings.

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
- It looks things up at most 8 times per question.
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
few minutes.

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

#### “The plan has changed”

Read it again before you decide. Only what you see right now is ever approved.
