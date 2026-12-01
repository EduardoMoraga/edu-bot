# Account sync: your bots on every computer of yours

Account sync keeps your bots, chats, memory, skills and routines the same on each of your computers. It works
through an account you already have, which is also where the data is kept:

- **Google:** a hidden Edu Bot folder in your Google Drive. See [Account sync with Google](account-sync-google.md).
- **GitHub:** a private repository of yours, named `edu-bot-sync`.

Every file there except a small format marker (and, on Google, each computer's file list) is encrypted on your
computer before it leaves, so Google or GitHub only ever holds ciphertext. One computer uses one of them at a time.

It is off until you connect. An Edu Bot that never connects behaves exactly as before.

## Connect the first computer

Until a computer is connected, the sidebar says **Sync your computers · Not connected** with **Connect**; you can hide
it on that computer.

1. Open **Settings → Your account → Sync your computers**. It only shows in this computer's own desktop window.
2. Press **Continue with Google** and sign in on the page your browser opens, or press **Continue with GitHub** and
   type the code on the GitHub page it opens.
   - If a button says sign-in isn't set up yet, use the other one. For GitHub you can also use **Paste a token**
     (see below).
3. On Google, Edu Bot uses its hidden folder in your Drive. On GitHub, it finds or creates the private repository
   `edu-bot-sync`, and it refuses a repository that is public.
4. It shows your **recovery phrase** once: 14 groups of 4 letters and digits. Keep it somewhere safe and press
   **I saved it**. It is never shown again.

The first sync starts about 30 seconds later. After that it syncs every 5 minutes and shortly after each bot answer.
**Sync now** runs one at once.

### A pasted token

Create a fine-grained token on GitHub:

- only for the repository `edu-bot-sync`;
- with **Contents: read and write**;
- create the private repository `edu-bot-sync` yourself first, because a token limited to one repository cannot
  create it.

Paste it under **Paste a token**.

## Connect another computer

Connect it with the same Google or GitHub account. It sees that the repository already has data and says **The key is
missing**. You can give it the key in two ways:

- type the recovery phrase (case, spaces and dashes don't matter, and a typo is caught);
- or press **Ask ‹computer› for it**, then say **Give the key** on that computer. This needs both computers on
  your own Tailscale network, the same Tailscale login, the same Google or GitHub account, and **Your other
  computers** turned on in the computer that gives the key. The key travels encrypted to a one-time key of the asking computer, and an ask expires after
  5 minutes.

## What syncs

| Syncs | Doesn't sync |
| --- | --- |
| Bots and their instructions (`SOUL.md`) | API keys, tokens and passwords: they never leave the computer, not even encrypted |
| Each bot's skills, and the skill library | Engine sign-ins (`claude`, `codex` and the others): sign in on each computer |
| Rooms | The default bot |
| Routines, with the computer that runs them | Attachments, extra files inside a skill's folder, and later changes to a sent message (reactions, card answers) |
| Each bot's memory files | Direct-message rooms |
| Chats (new messages are added; nothing is lost) | Edu brains (`~/.edu` has its own `edu sync`) |
| | Settings and `config.json` |

## When two computers change the same thing

- **Chats** merge message by message. Two computers that both added messages offline end with all of them.
- **A bot, skill or routine edited on two computers before they synced:** the newer edit wins, and the other one
  is kept as a copy named "‹name› (desde ‹computer›)". A notice in Sync your computers tells you, with **Dismiss**.
- **Memory files** merge their lines.
- **Something deleted** on one computer is deleted on the others.

## One list of bots

Once your computers sync, each one has every bot, so the app shows one list:

- **The same bot on two computers.** If each computer had its own bot with the same name (say Rugol), sync shows both,
  and Sync your computers and the sidebar say **Repeated bots: Rugol**. Pick the one to keep and press **Make them
  one**: it keeps its name, instructions and settings, and gets every conversation, memory file and skill of the other,
  its routines and its place in rooms. The other one is deleted on every computer. **They're different** keeps both, on
  that computer. Both computers sync right before and after, so no new message is left behind.
- **Your other computers in the rail.** A server you saved by hand that is one of your computers syncing with this one
  (matched by its Edu Bot id, which each computer tells the others in its encrypted sync data) gets no circle on the
  left: its bots are here already. It comes back if sync is turned off or signed out, and it stays while it is the
  place on screen.

## Routines: Runs on

A routine runs on one computer only, so it never runs twice. In the routine editor, **Runs on** picks the computer.
The others show "Runs on ‹computer›" and don't fire it. **Run now** always runs it on the computer where you press
it.

## A work computer

Turn on **Is it a work computer?** on a computer whose chats must stay there. It still receives everything from your
other computers, but it only sends bot definitions. To send one bot's chats from it as well, turn on **Sync
‹bot›'s chats from this computer**. That choice is stored on that computer only and never syncs.

## Disconnect

**Disconnect** removes the Google or GitHub sign-in from this computer. Your bots, chats and everything else stay here, and
the key stays sealed in this computer's vault, so connecting again needs no phrase. Connecting to a different account, or
switching between Google and GitHub, starts over: the old key and sync records are dropped, and the first sync
uploads everything to the new place. The old copy stays until you delete it (see [Account sync with
Google](account-sync-google.md#switch-between-google-and-github)).

## Where it lives

- The sign-in (GitHub's token or Google's refresh token) and the key are kept in Edu Bot's vault on each computer. They are never in `config.json`, a backup, a
  log or a reply.
- The sync records are in the `account-sync/` folder of the data folder (`~/.edubot`). Backups leave it out.
- On Google or GitHub: `format.json` (not secret: the format version), `keycheck`, and `devices/‹computer›/…`.
  Each computer writes only its own folder.

## If you lose the recovery phrase

Every computer keeps its full local copy, so nothing on your computers is lost. A new computer can still get the key
from one of yours with **Ask ‹computer› for it**. If no computer of yours with the key is left, the repository copy
can't be read: delete the Drive app data or the GitHub repository, and connect again to start a new one.

## Network

With Google, account sync talks to `accounts.google.com` (sign-in, in your browser), `oauth2.googleapis.com` and
`www.googleapis.com` (Drive). With GitHub, it talks to `github.com` (sign-in) and `api.github.com` (the repository).
It talks to your own computers over Tailscale for the key. See [Network](network.md).
