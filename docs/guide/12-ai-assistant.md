# 12. AI assistant

[← Remote maintenance over SSH](11-remote-maintenance-ssh.md) · [Contents](README.md)

The **AI assistant** answers questions about GateControl. It reads the handbook
and looks up what is going on on your server and your gateways. For example: “Do
any certificates expire soon?” or “Why does it report the router as gone every
day?”

> **In this version:** it can **only look things up and explain**, it changes
> nothing. After the installation it is **off**. Only administrators see it.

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
- **It changes nothing.** If you ask it to, it tells you where to do it yourself.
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
