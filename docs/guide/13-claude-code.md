# 13. Claude Code

[← AI assistant](12-ai-assistant.md) · [Contents](README.md)

**Claude Code** is an AI tool that works on your computer. You can allow it to
look things up in GateControl and to propose changes. Then you ask it, for
example: “Why is the gateway gone?” or say: “Switch on the preview for the
customer.”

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

1. Click **“Claude Code”** in the menu. With several Linux computers, choose the
   right one. You also get there from **Peers / Clients**: “⋯” of the computer,
   then **“Claude Code”**.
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
| Opening to the internet | Switching web addresses on and off | Ask, Off |
| Devices and gateways | Changing names and notes | Alone, Ask, Off |

“Alone” means: without asking you. For your own devices Claude asks all the same.
If you had connected Claude before, the new areas are **off** until you switch
them on.

## When Claude asks for permission

1. Your phone says “Claude asks for permission”. Tap **“View”** and sign in. You
   also find the request on the page “Claude Code”.
2. Read what changes. GateControl writes these facts. What Claude writes stands
   apart below them.
3. Tap **“Confirm with passkey”** or **“Reject”**.

If Claude renamed a device, its old name stands there as well for a week.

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
- It works only through the VPN. The access cannot be reached from the internet.
- After 600 lookups in an hour Claude waits until the next full hour.

## Troubleshooting

#### “Claude works on this computer”

You are confirming from the computer you want to connect. Open GateControl on
another device.

#### It stays at “Waiting for Claude Code”

- Did you run the command under the account you typed?
- Did you restart Claude Code after that?
- Is the computer online in GateControl, and is its agent up to date?
